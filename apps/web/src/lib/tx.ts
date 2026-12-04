import { authorizationTypedData, morphoAbi, skateFaucetAbi, tokenAbi, type SignedAuthorization, type SkateDeployment, type TxRequest } from "@skate/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { BaseError, ExecutionRevertedError, maxUint256, parseSignature, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { useConfig, type Config } from "wagmi";
import {
  getAccount,
  sendTransaction,
  signTypedData,
  switchChain,
  waitForTransactionReceipt,
  writeContract,
} from "wagmi/actions";
import { friendlyError, SIGN_AGAIN, type ErrorContext } from "./errors";
import { shortAddr } from "./format";
import { addPending, removePending, setLive } from "./pendingTx";
import { useRefreshSkate } from "./skate";

export type StepStatus = "todo" | "wallet" | "pending" | "done" | "error";

export interface TxStep {
  id: "approve" | "prepare" | "authorize" | "move" | "sweep" | "submit";
  label: string;
  hint: string;
  status: StepStatus;
  hash?: Hash;
  /** Sent, and its receipt is slow to come: it may still land, so nothing is sent again while it's waited for. */
  slow?: boolean;
  error?: string;
}

export interface ApproveNeed {
  token: Address;
  symbol: string;
  amount: bigint;
  unlimited: boolean;
  /** Who pulls the tokens: the user's skate9 account, or GeneralAdapter1 for a wallet-held position. */
  spender: Address;
  /** The step's hint, when the amount isn't simply exact or unlimited. */
  hint?: string;
}

export interface TxJob {
  deployment: SkateDeployment;
  chainId: number;
  user: Address;
  client: PublicClient;
  /** Set when the deposit token's allowance to the spender is short. */
  approve?: ApproveNeed;
  /**
   * Set when a wallet-held position's GeneralAdapter1 may not be authorized yet; the signature rides inside the bundle.
   * Account-held positions never need it. The runner reads the nonce, and whether it's still needed, right before
   * signing.
   */
  authorizeNonce?: bigint;
  /**
   * Moving a wallet position into the skate9 account: the wallet signs a Morpho permission for `authorized` and its
   * revoke, at the nonce read right before signing (`nonce` is only what the page last saw), and the account uses both
   * in the same transaction.
   */
  move?: { authorized: Address; nonce: bigint };
  /**
   * Transactions sent before the main one, as one step (e.g. moving from an older skate9 account: create the new
   * account, then let it take the old one's positions over).
   */
  prepare?: { label: string; txs: TxRequest[] };
  /**
   * Asked right before the main transaction is built: one to send first, or null for none, with its step added only
   * then. A whole close from a skate9 account sells whatever UniversalRouter holds of the collateral along with the
   * position, and someone's tokens parked there can drag the sale under its floor and revert it: this sweeps them to
   * the wallet first (2026-10-29 final F-02).
   */
  sweep?: { label: string; hint: string; tx: () => Promise<TxRequest | null> };
  /**
   * Builds the transaction once the (optional) signatures are known. May re-read chain state and re-plan, so the
   * amounts are fresh at send time rather than when the user first looked at the preview.
   */
  build: (authorization?: SignedAuthorization, move?: [SignedAuthorization, SignedAuthorization]) => TxRequest | Promise<TxRequest>;
  submitLabel: string;
  /** What the job does in a few words (e.g. "Open 2× cbBTC"), remembered while one of its transactions is pending. */
  title?: string;
  /**
   * Runs once the main transaction's receipt says success. Anything that records the action locally belongs here, so
   * a rejection or a revert leaves the old record alone.
   */
  onConfirmed?: () => void;
  /** The market and direction, so a refused swap is explained in the market's terms. */
  errorContext?: ErrorContext;
}

/**
 * Why viem's receipt wait returned another transaction's receipt: the wallet sent something else at the same nonce.
 * "repriced" is the same call at a higher fee (a speed-up); "cancelled" a 0-value transfer to itself; "replaced" any
 * other transaction.
 */
export type ReplacedReason = "cancelled" | "replaced" | "repriced";

/**
 * Throws unless a receipt that came back for a replacement is still the call that was sent: after a wallet's Cancel,
 * or anything else at that nonce, it never ran, and showing it done would say a close happened that didn't
 * (2026-10-29 S-05).
 */
export function assertNotReplaced(reason: ReplacedReason | undefined): void {
  if (reason === "cancelled") throw new Error("Cancelled in your wallet.");
  if (reason === "replaced") throw new Error("Replaced by another transaction in your wallet.");
}

/** What the runner asks of the wallet and the chain (wagmi's actions in the app). */
export interface TxIo {
  /** The wallet's chain now. */
  chainId: () => number | undefined;
  /** The wallet's connected account now: every prompt must come from the job's user. */
  account?: () => Address | undefined;
  switchChain: (chainId: number) => Promise<void>;
  approve: (token: Address, spender: Address, amount: bigint) => Promise<Hash>;
  send: (tx: TxRequest, gas: bigint) => Promise<Hash>;
  sign: (typed: ReturnType<typeof authorizationTypedData>) => Promise<Hex>;
  /**
   * One wait for the receipt, reverted or not; it may time out or fail like any RPC read. `replaced` when the receipt
   * is another transaction's at the same nonce: why, and its hash.
   */
  receipt: (hash: Hash) => Promise<{ status: "success" | "reverted"; blockNumber: bigint; replaced?: { reason: ReplacedReason; hash: Hash } }>;
  /** Why a transaction that landed in `blockNumber` reverted: its call replayed, and the error that gave (if any). */
  revertReason?: (hash: Hash, blockNumber: bigint) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Gas limit: the node's estimate plus 30%. Actions nest several calls deep (account or Bundler3, then Morpho, its
 * callback, the router and the pool), and under the 63/64 forwarding rule a bare estimate can run out of gas in the
 * innermost call once the state moves by a block. The estimate also simulates, so a revert surfaces its reason here.
 */
async function estimateTxGas(client: Pick<PublicClient, "estimateGas">, account: Address, tx: TxRequest): Promise<bigint> {
  return ((await client.estimateGas({ account, to: tx.to, data: tx.data })) * 13n) / 10n;
}

/** How long a signed Morpho authorization stays usable, from the chain's own clock. */
export const SIGNATURE_TTL_S = 600n;

/** How long a sent transaction is waited for before the page stops (it says to check the explorer first). */
const CONFIRM_FOR_MS = 30 * 60_000;

export function planSteps(job: Pick<TxJob, "approve" | "authorizeNonce" | "move" | "prepare" | "submitLabel">): TxStep[] {
  const steps: TxStep[] = [];
  if (job.approve) {
    steps.push({
      id: "approve",
      label: `Approve ${job.approve.symbol}`,
      hint: job.approve.hint ?? (job.approve.unlimited ? "Unlimited, asked once" : "Exact amount"),
      status: "todo",
    });
  }
  if (job.prepare) {
    const n = job.prepare.txs.length;
    steps.push({ id: "prepare", label: job.prepare.label, hint: n > 1 ? `${n} transactions` : "One transaction", status: "todo" });
  }
  if (job.authorizeNonce !== undefined) {
    steps.push({
      id: "authorize",
      label: "Allow Morpho's adapter",
      hint: "Free signature. Covers your Morpho positions until you turn it off.",
      status: "todo",
    });
  }
  if (job.move) steps.push({ id: "move", label: "Allow the move", hint: "Two free signatures", status: "todo" });
  steps.push({ id: "submit", label: job.submitLabel, hint: "One transaction", status: "todo" });
  return steps;
}

/**
 * `steps` with step `id` patched. A step the job adds only once it's needed (sweep) isn't listed yet: its first patch,
 * which carries its label, puts it just before the main transaction's.
 */
export function patchSteps(steps: TxStep[], id: TxStep["id"], p: Partial<TxStep>): TxStep[] {
  if (steps.some((x) => x.id === id)) return steps.map((x) => (x.id === id ? { ...x, ...p } : x));
  if (p.label === undefined) return steps;
  const step: TxStep = { hint: "", status: "todo", ...p, id, label: p.label };
  const at = steps.findIndex((x) => x.id === "submit");
  return at < 0 ? [...steps, step] : [...steps.slice(0, at), step, ...steps.slice(at)];
}

/** A move's signatures were used (or overtaken) before it could land: v9 says NotAuthorized, v8's Morpho "unauthorized". */
const signaturesUsed = (e: unknown, ctx: ErrorContext | undefined) => friendlyError(e, { ...ctx, move: true }) === SIGN_AGAIN;

/**
 * Runs approve → [prepare] → [sign] → send for one job, reporting each step through `patch`. Once a transaction has a
 * hash it is waited for until its receipt says how it went: a slow or failing receipt read only marks the step
 * `slow` (and calls `onPending`, to refresh what the page shows), never failed, so nothing is sent twice. Morpho
 * signatures take the nonce and the deadline from the chain right before signing. Resolves to the main transaction's
 * hash, or null if a step failed (that step carries the error).
 */
export async function runJob(
  job: TxJob,
  io: TxIo,
  patch: (id: TxStep["id"], p: Partial<TxStep>) => void,
  hooks: {
    onPending?: () => void;
    /** A transaction of step `id` was sent. */
    onSent?: (id: TxStep["id"], hash: Hash) => void;
    /** `hash` has a receipt, its own or a replacement's: it's no longer pending. */
    onSettled?: (hash: Hash) => void;
  } = {},
): Promise<Hash | null> {
  let current: TxStep["id"] = job.approve
    ? "approve"
    : job.prepare
      ? "prepare"
      : job.authorizeNonce !== undefined
        ? "authorize"
        : job.move
          ? "move"
          : "submit";

  /**
   * Wait for `hash` on step `id`: through timeouts and RPC errors, until a receipt (or CONFIRM_FOR_MS) says. A receipt
   * that says it reverted fails the step at once, with the reason a replay of its call gives. One for a transaction
   * the wallet cancelled or replaced fails it too; a sped-up one is the same call, and its hash is what landed.
   */
  const confirm = async (id: TxStep["id"], hash: Hash): Promise<Hash> => {
    const since = Date.now();
    for (let attempt = 0; ; attempt++) {
      let r: Awaited<ReturnType<TxIo["receipt"]>>;
      try {
        r = await io.receipt(hash);
      } catch {
        if (Date.now() - since > CONFIRM_FOR_MS) throw new Error("Not confirmed yet. Check the explorer before trying again.");
        patch(id, { status: "pending", hash, slow: true });
        hooks.onPending?.();
        await io.sleep(Math.min(2_000 * 2 ** attempt, 15_000));
        continue;
      }
      hooks.onSettled?.(hash);
      assertNotReplaced(r.replaced?.reason);
      const landed = r.replaced?.hash ?? hash;
      if (r.status === "success") return landed;
      throw (await io.revertReason?.(landed, r.blockNumber).catch(() => undefined)) ?? new Error("Transaction reverted.");
    }
  };

  /**
   * The job was planned, estimated and its account picked for `job.user`: a wallet switched to another account since
   * would prompt from that one, e.g. a first trade's createAndCall opening on its own account (2026-10-29 S-06).
   */
  const sameAccount = () => {
    if (!io.account) return;
    if (io.account()?.toLowerCase() !== job.user.toLowerCase()) throw new Error(`Your wallet switched accounts. Switch back to ${shortAddr(job.user)}.`);
  };

  const signAuthorization = async (authorized: Address, isAuthorized: boolean, nonce: bigint, deadline: bigint): Promise<SignedAuthorization> => {
    sameAccount();
    const message = { authorizer: job.user, authorized, isAuthorized, nonce, deadline };
    const sig = await io.sign(authorizationTypedData({ chainId: job.chainId, morpho: job.deployment.morpho, ...message }));
    const { r, s, v, yParity } = parseSignature(sig);
    return { authorization: message, signature: { v: Number(v ?? BigInt(yParity + 27)), r, s } };
  };
  /** The wallet's Morpho nonce and a deadline from the chain's clock, read right before signing. */
  const freshNonce = async () => {
    const [nonce, block] = await Promise.all([
      job.client.readContract({ address: job.deployment.morpho, abi: morphoAbi, functionName: "nonce", args: [job.user] }),
      job.client.getBlock(),
    ]);
    return { nonce, deadline: block.timestamp + SIGNATURE_TTL_S };
  };
  /** The move's permission and its revoke, at the nonce now. */
  const signMove = async (): Promise<[SignedAuthorization, SignedAuthorization]> => {
    current = "move";
    patch("move", { status: "wallet" });
    const { nonce, deadline } = await freshNonce();
    const pair: [SignedAuthorization, SignedAuthorization] = [
      await signAuthorization(job.move!.authorized, true, nonce, deadline),
      await signAuthorization(job.move!.authorized, false, nonce + 1n, deadline),
    ];
    patch("move", { status: "done" });
    return pair;
  };

  try {
    if (io.chainId() !== job.chainId) await io.switchChain(job.chainId);

    if (job.approve) {
      current = "approve";
      patch("approve", { status: "wallet" });
      sameAccount();
      const hash = await io.approve(job.approve.token, job.approve.spender, job.approve.unlimited ? maxUint256 : job.approve.amount);
      hooks.onSent?.("approve", hash);
      patch("approve", { status: "pending", hash });
      patch("approve", { status: "done", slow: false, hash: await confirm("approve", hash) });
    }

    if (job.prepare) {
      current = "prepare";
      for (const tx of job.prepare.txs) {
        patch("prepare", { status: "wallet" });
        const gas = await estimateTxGas(job.client, job.user, tx);
        sameAccount();
        const hash = await io.send(tx, gas);
        hooks.onSent?.("prepare", hash);
        patch("prepare", { status: "pending", hash });
        patch("prepare", { hash: await confirm("prepare", hash) });
      }
      patch("prepare", { status: "done", slow: false });
    }

    let authorization: SignedAuthorization | undefined;
    if (job.authorizeNonce !== undefined) {
      current = "authorize";
      patch("authorize", { status: "wallet" });
      const ga1 = job.deployment.generalAdapter1;
      const already = await job.client.readContract({ address: job.deployment.morpho, abi: morphoAbi, functionName: "isAuthorized", args: [job.user, ga1] });
      if (!already) {
        const { nonce, deadline } = await freshNonce();
        authorization = await signAuthorization(ga1, true, nonce, deadline);
      }
      patch("authorize", { status: "done" });
    }

    let move = job.move ? await signMove() : undefined;

    // A failed read here fails the main step: nothing has been sent for it.
    current = "submit";
    const sweep = job.sweep ? await job.sweep.tx() : null;
    if (sweep) {
      current = "sweep";
      patch("sweep", { label: job.sweep!.label, hint: job.sweep!.hint, status: "wallet" });
      const gas = await estimateTxGas(job.client, job.user, sweep);
      sameAccount();
      const hash = await io.send(sweep, gas);
      hooks.onSent?.("sweep", hash);
      patch("sweep", { status: "pending", hash });
      patch("sweep", { status: "done", slow: false, hash: await confirm("sweep", hash) });
    }

    current = "submit";
    patch("submit", { status: "wallet" });
    let tx = await job.build(authorization, move);
    let gas: bigint;
    try {
      gas = await estimateTxGas(job.client, job.user, tx);
    } catch (e) {
      // The move's signatures were used before it could land (a stale nonce, or someone applied them): sign again once.
      if (!job.move || !signaturesUsed(e, job.errorContext)) throw e;
      move = await signMove();
      current = "submit";
      patch("submit", { status: "wallet" });
      tx = await job.build(authorization, move);
      gas = await estimateTxGas(job.client, job.user, tx);
    }
    sameAccount();
    const sent = await io.send(tx, gas);
    hooks.onSent?.("submit", sent);
    patch("submit", { status: "pending", hash: sent });
    const hash = await confirm("submit", sent);
    patch("submit", { status: "done", slow: false, hash });
    job.onConfirmed?.();
    return hash;
  } catch (e) {
    console.warn("[skate9] transaction step failed", e);
    patch(current, { status: "error", slow: false, error: friendlyError(e, job.errorContext) });
    return null;
  }
}

/**
 * The runner's wallet (wagmi's actions on `config`, each from `account`, the job's user: wagmi refuses an account the
 * wallet isn't connected with) and chain (`client`, the read chain's public client). Receipts come from viem's own
 * action, which returns a reverted receipt as one: wagmi's replays the call and throws, which would read as a slow
 * receipt and leave the step waiting.
 */
export function makeIo(
  config: Config,
  chainIdNum: number,
  client: Pick<PublicClient, "waitForTransactionReceipt" | "getTransaction" | "call">,
  account: Address,
): TxIo {
  type ChainId = (typeof config)["chains"][number]["id"];
  const chainId = chainIdNum as ChainId;
  return {
    chainId: () => getAccount(config).chainId,
    account: () => getAccount(config).address,
    switchChain: async (id) => void (await switchChain(config, { chainId: id as ChainId })),
    approve: (token, spender, amount) =>
      writeContract(config, { account, address: token, abi: tokenAbi, functionName: "approve", args: [spender, amount], chainId }),
    send: (tx, gas) => sendTransaction(config, { account, to: tx.to, data: tx.data, gas, chainId }),
    sign: (typed) => signTypedData(config, { account, ...typed }),
    receipt: async (hash) => {
      let replaced: { reason: ReplacedReason; hash: Hash } | undefined;
      const r = await client.waitForTransactionReceipt({
        hash,
        timeout: 60_000,
        onReplaced: (x) => void (replaced = { reason: x.reason, hash: x.transaction.hash }),
      });
      return { status: r.status, blockNumber: r.blockNumber, ...(replaced && { replaced }) };
    },
    // On the state it ran on (the block before its own); only a revert counts as the reason, not a failed read.
    revertReason: async (hash, blockNumber) => {
      const tx = await client.getTransaction({ hash });
      if (!tx.to) return undefined;
      try {
        await client.call({ account: tx.from, to: tx.to, data: tx.input, value: tx.value, gas: tx.gas, blockNumber: blockNumber - 1n });
        return undefined;
      } catch (e) {
        return e instanceof BaseError && e.walk((x) => x instanceof ExecutionRevertedError) ? e : undefined;
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** Runs approve → [sign] → send, tracking each step's status for the stepper. */
export function useTxRunner(onSuccess?: () => void) {
  const config = useConfig();
  const refresh = useRefreshSkate();
  const [steps, setSteps] = useState<TxStep[] | null>(null);
  const [running, setRunning] = useState(false);
  const busy = useRef(false);
  // Sent and shown here: the island leaves them to this view until it goes away.
  const shown = useRef(new Set<Hash>());
  useEffect(() => {
    const own = shown.current;
    return () => own.forEach((h) => setLive(h, false));
  }, []);

  const patch = useCallback((id: TxStep["id"], p: Partial<TxStep>) => setSteps((s) => (s ? patchSteps(s, id, p) : null)), []);

  const reset = useCallback(() => setSteps(null), []);

  const run = useCallback(
    async (job: TxJob): Promise<Hash | null> => {
      // Held until the last hash resolves: a transaction that's still waiting for its receipt is never sent again.
      if (busy.current) return null;
      busy.current = true;
      setRunning(true);
      setSteps(planSteps(job));
      try {
        const hash = await runJob(job, makeIo(config, job.chainId, job.client, job.user), patch, {
          onPending: () => void refresh(),
          onSent: (id, sent) => {
            addPending({ chainId: job.chainId, user: job.user, hash: sent, label: job.title ?? job.submitLabel, rest: id !== "submit" });
            shown.current.add(sent);
            setLive(sent, true);
          },
          onSettled: (sent) => {
            removePending(job.chainId, job.user, sent);
            shown.current.delete(sent);
            setLive(sent, false);
          },
        });
        if (hash) onSuccess?.();
        return hash;
      } finally {
        busy.current = false;
        setRunning(false);
      }
    },
    [config, onSuccess, patch, refresh],
  );

  return { steps, running, run, reset };
}

export interface SimpleTxState {
  status: StepStatus;
  hash?: Hash;
  error?: string;
}

/** A single faucet() call with the same status model as the stepper. */
export function useFaucetTx(onSuccess?: () => void) {
  const config = useConfig();
  const [state, setState] = useState<SimpleTxState>({ status: "todo" });
  const send = useCallback(
    /** `faucet`: the deployment's SkateFaucet, which mints `token` (Base's B20 stocks); null: the token's own faucet(). */
    async (token: Address, chainIdNum: number, faucet: Address | null = null) => {
      const chainId = chainIdNum as (typeof config)["chains"][number]["id"];
      setState({ status: "wallet" });
      try {
        if (getAccount(config).chainId !== chainIdNum) await switchChain(config, { chainId });
        const hash = faucet
          ? await writeContract(config, { address: faucet, abi: skateFaucetAbi, functionName: "faucet", args: [token], chainId })
          : await writeContract(config, { address: token, abi: tokenAbi, functionName: "faucet", chainId });
        setState({ status: "pending", hash });
        let replaced: ReplacedReason | undefined;
        const r = await waitForTransactionReceipt(config, { hash, chainId, onReplaced: (x) => void (replaced = x.reason) });
        assertNotReplaced(replaced);
        if (r.status !== "success") throw new Error("Faucet transaction reverted.");
        setState({ status: "done", hash });
        onSuccess?.();
      } catch (e) {
        console.warn("[skate9] faucet failed", e);
        setState({ status: "error", error: friendlyError(e) });
      }
    },
    [config, onSuccess],
  );
  return { ...state, send };
}
