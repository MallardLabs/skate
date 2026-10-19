import { authorizationTypedData, tokenAbi, type SignedAuthorization, type SkateDeployment, type TxRequest } from "@skate/sdk";
import { useCallback, useRef, useState } from "react";
import { maxUint256, parseSignature, type Address, type Hash, type PublicClient } from "viem";
import { useConfig } from "wagmi";
import {
  getAccount,
  sendTransaction,
  signTypedData,
  switchChain,
  waitForTransactionReceipt,
  writeContract,
} from "wagmi/actions";
import { friendlyError, type ErrorContext } from "./errors";

export type StepStatus = "todo" | "wallet" | "pending" | "done" | "error";

export interface TxStep {
  id: "approve" | "prepare" | "authorize" | "move" | "submit";
  label: string;
  hint: string;
  status: StepStatus;
  hash?: Hash;
  error?: string;
}

export interface ApproveNeed {
  token: Address;
  symbol: string;
  amount: bigint;
  unlimited: boolean;
  /** Who pulls the tokens: the user's skate9 account, or GeneralAdapter1 for a wallet-held position. */
  spender: Address;
}

export interface TxJob {
  deployment: SkateDeployment;
  chainId: number;
  user: Address;
  client: PublicClient;
  /** Set when the deposit token's allowance to the spender is short. */
  approve?: ApproveNeed;
  /**
   * Morpho nonce, set when a wallet-held position's GeneralAdapter1 isn't authorized yet; the signature rides inside
   * the bundle. Account-held positions never need it.
   */
  authorizeNonce?: bigint;
  /**
   * Moving a wallet position into the skate9 account: the wallet signs a Morpho permission for `authorized` (nonce
   * `nonce`) and its revoke (nonce + 1), and the account uses both in the same transaction.
   */
  move?: { authorized: Address; nonce: bigint };
  /**
   * Transactions sent before the main one, as one step (e.g. moving from an older skate9 account: create the new
   * account, then let it take the old one's positions over).
   */
  prepare?: { label: string; txs: TxRequest[] };
  /**
   * Builds the transaction once the (optional) signatures are known. May re-read chain state and re-plan, so the
   * amounts are fresh at send time rather than when the user first looked at the preview.
   */
  build: (authorization?: SignedAuthorization, move?: [SignedAuthorization, SignedAuthorization]) => TxRequest | Promise<TxRequest>;
  submitLabel: string;
  /**
   * Runs once the main transaction's receipt says success. Anything that records the action locally belongs here, so
   * a rejection or a revert leaves the old record alone.
   */
  onConfirmed?: () => void;
  /** The market and direction, so a refused swap is explained in the market's terms. */
  errorContext?: ErrorContext;
}

/**
 * Gas limit: the node's estimate plus 30%. Actions nest several calls deep (account or Bundler3, then Morpho, its
 * callback, the router and the pool), and under the 63/64 forwarding rule a bare estimate can run out of gas in the
 * innermost call once the state moves by a block. The estimate also simulates, so a revert surfaces its reason here.
 */
async function estimateTxGas(client: PublicClient, account: Address, tx: TxRequest): Promise<bigint> {
  return ((await client.estimateGas({ account, to: tx.to, data: tx.data })) * 13n) / 10n;
}

export function planSteps(job: Pick<TxJob, "approve" | "authorizeNonce" | "move" | "prepare" | "submitLabel">): TxStep[] {
  const steps: TxStep[] = [];
  if (job.approve) {
    steps.push({
      id: "approve",
      label: `Approve ${job.approve.symbol}`,
      hint: job.approve.unlimited ? "Unlimited, asked once" : "Exact amount",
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
      label: "Authorize skate9",
      hint: "Free signature, no gas",
      status: "todo",
    });
  }
  if (job.move) steps.push({ id: "move", label: "Allow the move", hint: "Two free signatures", status: "todo" });
  steps.push({ id: "submit", label: job.submitLabel, hint: "One transaction", status: "todo" });
  return steps;
}

/** Runs approve → [sign] → send, tracking each step's status for the stepper. */
export function useTxRunner(onSuccess?: () => void) {
  const config = useConfig();
  const [steps, setSteps] = useState<TxStep[] | null>(null);
  const [running, setRunning] = useState(false);
  const busy = useRef(false);

  const patch = useCallback(
    (id: TxStep["id"], p: Partial<TxStep>) =>
      setSteps((s) => s?.map((x) => (x.id === id ? { ...x, ...p } : x)) ?? null),
    [],
  );

  const reset = useCallback(() => setSteps(null), []);

  const run = useCallback(
    async (job: TxJob): Promise<Hash | null> => {
      if (busy.current) return null;
      busy.current = true;
      setRunning(true);
      setSteps(planSteps(job));
      let current: TxStep["id"] = job.approve
        ? "approve"
        : job.prepare
          ? "prepare"
          : job.authorizeNonce !== undefined
            ? "authorize"
            : job.move
              ? "move"
              : "submit";
      const chainId = job.chainId as (typeof config)["chains"][number]["id"];
      try {
        if (getAccount(config).chainId !== job.chainId) await switchChain(config, { chainId });

        if (job.approve) {
          current = "approve";
          patch("approve", { status: "wallet" });
          const hash = await writeContract(config, {
            address: job.approve.token,
            abi: tokenAbi,
            functionName: "approve",
            args: [job.approve.spender, job.approve.unlimited ? maxUint256 : job.approve.amount],
            chainId,
          });
          patch("approve", { status: "pending", hash });
          const r = await waitForTransactionReceipt(config, { hash, chainId });
          if (r.status !== "success") throw new Error("Approval reverted.");
          patch("approve", { status: "done" });
        }

        if (job.prepare) {
          current = "prepare";
          for (const tx of job.prepare.txs) {
            patch("prepare", { status: "wallet" });
            const gas = await estimateTxGas(job.client, job.user, tx);
            const hash = await sendTransaction(config, { to: tx.to, data: tx.data, gas, chainId });
            patch("prepare", { status: "pending", hash });
            const r = await waitForTransactionReceipt(config, { hash, chainId });
            if (r.status !== "success") throw new Error("Transaction reverted.");
          }
          patch("prepare", { status: "done" });
        }

        let authorization: SignedAuthorization | undefined;
        if (job.authorizeNonce !== undefined) {
          current = "authorize";
          patch("authorize", { status: "wallet" });
          const message = {
            authorizer: job.user,
            authorized: job.deployment.generalAdapter1,
            isAuthorized: true,
            nonce: job.authorizeNonce,
            deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          };
          const typed = authorizationTypedData({ chainId: job.chainId, morpho: job.deployment.morpho, ...message });
          const sig = await signTypedData(config, typed);
          const { r, s, v, yParity } = parseSignature(sig);
          authorization = { authorization: message, signature: { v: Number(v ?? BigInt(yParity + 27)), r, s } };
          patch("authorize", { status: "done" });
        }

        let move: [SignedAuthorization, SignedAuthorization] | undefined;
        if (job.move) {
          current = "move";
          patch("move", { status: "wallet" });
          const sign = async (isAuthorized: boolean, nonce: bigint): Promise<SignedAuthorization> => {
            const message = {
              authorizer: job.user,
              authorized: job.move!.authorized,
              isAuthorized,
              nonce,
              deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
            };
            const sig = await signTypedData(config, authorizationTypedData({ chainId: job.chainId, morpho: job.deployment.morpho, ...message }));
            const { r, s, v, yParity } = parseSignature(sig);
            return { authorization: message, signature: { v: Number(v ?? BigInt(yParity + 27)), r, s } };
          };
          move = [await sign(true, job.move.nonce), await sign(false, job.move.nonce + 1n)];
          patch("move", { status: "done" });
        }

        current = "submit";
        patch("submit", { status: "wallet" });
        const tx = await job.build(authorization, move);
        const gas = await estimateTxGas(job.client, job.user, tx);
        const hash = await sendTransaction(config, { to: tx.to, data: tx.data, gas, chainId });
        patch("submit", { status: "pending", hash });
        const r = await waitForTransactionReceipt(config, { hash, chainId });
        if (r.status !== "success") throw new Error("Transaction reverted.");
        patch("submit", { status: "done" });
        job.onConfirmed?.();
        onSuccess?.();
        return hash;
      } catch (e) {
        console.warn("[skate9] transaction step failed", e);
        patch(current, { status: "error", error: friendlyError(e, job.errorContext) });
        return null;
      } finally {
        busy.current = false;
        setRunning(false);
      }
    },
    [config, onSuccess, patch],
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
    async (token: Address, chainIdNum: number) => {
      const chainId = chainIdNum as (typeof config)["chains"][number]["id"];
      setState({ status: "wallet" });
      try {
        if (getAccount(config).chainId !== chainIdNum) await switchChain(config, { chainId });
        const hash = await writeContract(config, { address: token, abi: tokenAbi, functionName: "faucet", chainId });
        setState({ status: "pending", hash });
        const r = await waitForTransactionReceipt(config, { hash, chainId });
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
