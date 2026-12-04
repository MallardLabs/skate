/**
 * The transaction runner, with the wallet and the RPC stood in:
 * - once a hash exists, a slow or failed receipt read never shows the trade as failed or lets it be sent again; it
 *   says "Sent, waiting for confirmation" and keeps asking (B:L-19); a receipt that says it reverted fails the step at
 *   once, with the reason a replay of the call gives;
 * - Morpho signatures use the nonce and the chain's clock read right before signing, skip an authorization that's
 *   already there, and are signed again once if a move finds them used (B:L-16, 10-19:SIG-3);
 * - the adapter step says what it allows (B:L-20, A:H677).
 */
import { accountAbi, deployments, type TxRequest } from "@skate/sdk";
import { createPublicClient, custom, encodeErrorResult, getAddress, WaitForTransactionReceiptTimeoutError, type Address, type CallParameters, type Hash, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { assertNotReplaced, makeIo, planSteps, runJob, type TxIo, type TxJob, type TxStep } from "./tx";

const d = deployments[46630]!;
const user = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const account = getAddress("0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2");
const TX: TxRequest = { to: account, data: "0x1234" };
const HASH = `0x${"ab".repeat(32)}` as Hash;
const BLOCK_TIME = 1_790_000_000n;

interface World {
  nonce: bigint;
  authorized: boolean;
  /** Receipt answers in order: "success", "reverted", or an error to throw. */
  receipts: ("success" | "reverted" | Error)[];
  /** estimateGas failures, in order, before it succeeds. */
  estimateErrors: Error[];
}

function setup(w: Partial<World> = {}) {
  const world: World = { nonce: 5n, authorized: false, receipts: ["success"], estimateErrors: [], ...w };
  const calls = { sent: [] as TxRequest[], signed: [] as { nonce: bigint; deadline: bigint; isAuthorized: boolean; authorized: string }[], receiptReads: 0, slept: 0 };
  const client = {
    getBlock: async () => ({ timestamp: BLOCK_TIME }),
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "nonce") return world.nonce;
      if (functionName === "isAuthorized") return world.authorized;
      throw new Error(functionName);
    },
    estimateGas: async () => {
      const e = world.estimateErrors.shift();
      if (e) throw e;
      return 100_000n;
    },
  };
  const io: TxIo = {
    chainId: () => 46630,
    switchChain: async () => {},
    approve: async () => HASH,
    send: async (tx) => {
      calls.sent.push(tx);
      return HASH;
    },
    sign: async (typed) => {
      const m = typed.message as { nonce: bigint; deadline: bigint; isAuthorized: boolean; authorized: string };
      calls.signed.push({ nonce: m.nonce, deadline: m.deadline, isAuthorized: m.isAuthorized, authorized: m.authorized });
      return `0x${"11".repeat(32)}${"22".repeat(32)}1b` as Hex;
    },
    receipt: async () => {
      calls.receiptReads++;
      const r = world.receipts.shift() ?? "success";
      if (r instanceof Error) throw r;
      return { status: r, blockNumber: 100n };
    },
    sleep: async () => {
      calls.slept++;
    },
  };
  return { world, calls, client, io };
}

function job(client: unknown, over: Partial<TxJob> = {}): TxJob {
  return {
    deployment: d,
    chainId: 46630,
    user,
    client: client as never,
    submitLabel: "Open position",
    build: () => TX,
    ...over,
  };
}

/** Runs a job and records every state each step went through. */
async function run(j: TxJob, io: TxIo, hooks: Parameters<typeof runJob>[3] = {}) {
  let steps: TxStep[] = planSteps(j);
  const seen: TxStep[][] = [];
  const patch = (id: TxStep["id"], p: Partial<TxStep>) => {
    steps = steps.map((s) => (s.id === id ? { ...s, ...p } : s));
    seen.push(steps);
  };
  const hash = await runJob(j, io, patch, hooks);
  return { hash, steps, seen };
}

describe("a sent transaction is never shown as failed by a receipt read (B:L-19)", () => {
  it("keeps waiting through a timeout and a flaky RPC, then lands, sent once", async () => {
    const { calls, client, io } = setup({
      receipts: [new WaitForTransactionReceiptTimeoutError({ hash: HASH }), new Error("HTTP request failed. Status: 429"), "success"],
    });
    let pending = 0;
    const { hash, steps, seen } = await run(job(client), io, { onPending: () => pending++ });
    expect(hash).toBe(HASH);
    expect(calls.sent).toHaveLength(1);
    expect(steps.at(-1)).toMatchObject({ id: "submit", status: "done", hash: HASH });
    // While it waited: still pending, with the hash for the explorer link, saying it was sent.
    expect(seen.some((s) => s.at(-1)!.status === "pending" && s.at(-1)!.slow && s.at(-1)!.hash === HASH)).toBe(true);
    expect(seen.every((s) => s.every((x) => x.status !== "error"))).toBe(true);
    // Positions and allowances refresh while it waits.
    expect(pending).toBeGreaterThan(0);
  });

  it("waits for an approval's receipt the same way", async () => {
    const { calls, client, io } = setup({ receipts: [new WaitForTransactionReceiptTimeoutError({ hash: HASH }), "success", "success"] });
    const approve = { token: d.usdg, symbol: "USDG", amount: 1n, unlimited: false, spender: account };
    const { hash, steps } = await run(job(client, { approve }), io);
    expect(hash).toBe(HASH);
    expect(steps.map((s) => s.status)).toEqual(["done", "done"]);
    expect(calls.sent).toHaveLength(1);
  });

  it("fails only on a receipt that says it reverted", async () => {
    const { client, io } = setup({ receipts: ["reverted"] });
    const { hash, steps } = await run(job(client), io);
    expect(hash).toBeNull();
    expect(steps.at(-1)).toMatchObject({ status: "error", hash: HASH });
  });

  it("fails at once on a revert the chain reports, with its reason, through the app's own receipt reads", async () => {
    // The chain's client as viem gives it: a reverted receipt comes back as one, and a replay of the call says why.
    const reason = encodeErrorResult({ abi: accountAbi, errorName: "FeeAboveMax", args: [20n, 10n] });
    const reads = { receipt: 0, replayedAt: [] as (bigint | undefined)[] };
    // viem's own call over a node that reverts it, so the error has the shape a real replay gives.
    const node = createPublicClient({
      transport: custom(
        {
          request: async ({ method }) => {
            if (method !== "eth_call") throw new Error(method);
            throw Object.assign(new Error("execution reverted"), { code: 3, data: reason });
          },
        },
        { retryCount: 0 },
      ),
    });
    const chain = {
      chain: { id: 46630 },
      waitForTransactionReceipt: async () => {
        reads.receipt++;
        return { status: "reverted", blockNumber: 100n, transactionHash: HASH };
      },
      getTransaction: async () => ({ hash: HASH, from: user, to: account, input: TX.data, value: 0n, gas: 300_000n, type: "eip1559", blockNumber: 100n }),
      call: (args: CallParameters) => {
        reads.replayedAt.push(args.blockNumber);
        return node.call(args);
      },
    };
    const { client, io } = setup();
    const real = makeIo({ getClient: () => chain } as never, 46630, chain as never, user);
    let slept = 0;
    const wired: TxIo = {
      ...io,
      receipt: real.receipt,
      revertReason: real.revertReason,
      sleep: async () => {
        // A step that keeps waiting on a reverted transaction: stop the loop here.
        if (++slept > 3) throw new Error("still waiting");
      },
    };
    const { hash, steps, seen } = await run(job(client), wired);
    expect(hash).toBeNull();
    expect(reads.receipt).toBe(1);
    expect(seen.some((s) => s.some((x) => x.slow))).toBe(false);
    expect(steps.at(-1)).toMatchObject({ status: "error", hash: HASH, error: "skate9's fee went up. Check the new preview." });
    // Replayed on the state it ran on: the block before its own.
    expect(reads.replayedAt).toEqual([99n]);
  });

  it("says it reverted when a replay can't say why", async () => {
    const chain = {
      waitForTransactionReceipt: async () => ({ status: "reverted", blockNumber: 100n, transactionHash: HASH }),
      getTransaction: async () => ({ hash: HASH, from: user, to: account, input: TX.data, value: 0n, gas: 300_000n }),
      // The archive state is gone: a failed read, not a revert.
      call: async () => {
        throw new Error("missing trie node");
      },
    };
    const { client, io } = setup();
    const real = makeIo({ getClient: () => chain } as never, 46630, chain as never, user);
    const { steps } = await run(job(client), { ...io, receipt: real.receipt, revertReason: real.revertReason });
    expect(steps.at(-1)).toMatchObject({ status: "error", error: "Transaction reverted." });
  });

  it("says so the step is waiting on a sent transaction", () => {
    expect(planSteps({ submitLabel: "x" })[0]!.slow).toBeUndefined();
  });
});

describe("signatures from fresh chain state (B:L-16, 10-19:SIG-3)", () => {
  it("signs a move at the nonce read right before signing, with a deadline about 10 minutes from the chain's clock", async () => {
    const { calls, client, io } = setup({ nonce: 9n });
    let got: unknown;
    await run(job(client, { move: { authorized: account, nonce: 3n }, build: (_a, m) => ((got = m), TX) }), io);
    expect(calls.signed.map((s) => [s.nonce, s.isAuthorized])).toEqual([
      [9n, true],
      [10n, false],
    ]);
    for (const s of calls.signed) expect(s.deadline).toBe(BLOCK_TIME + 600n);
    expect(got).toHaveLength(2);
  });

  it("signs the adapter's authorization at the fresh nonce", async () => {
    const { calls, client, io } = setup({ nonce: 4n });
    let got: unknown;
    await run(job(client, { authorizeNonce: 1n, build: (a) => ((got = a), TX) }), io);
    expect(calls.signed).toEqual([{ nonce: 4n, deadline: BLOCK_TIME + 600n, isAuthorized: true, authorized: d.generalAdapter1 }]);
    expect(got).toBeDefined();
  });

  it("asks for no signature when the adapter is already authorized", async () => {
    const { calls, client, io } = setup({ authorized: true });
    let got: unknown = "unset";
    const { steps } = await run(job(client, { authorizeNonce: 1n, build: (a) => ((got = a), TX) }), io);
    expect(calls.signed).toHaveLength(0);
    expect(got).toBeUndefined();
    expect(steps.find((s) => s.id === "authorize")!.status).toBe("done");
  });

  it("signs a move again once when its signatures were used before it landed", async () => {
    const used = Object.assign(new Error("execution reverted"), { cause: { data: encodeErrorResult({ abi: accountAbi, errorName: "NotAuthorized" }) } });
    const { world, calls, client, io } = setup({ nonce: 9n, estimateErrors: [used] });
    const built: unknown[] = [];
    const j = job(client, {
      move: { authorized: account, nonce: 9n },
      build: (_a, m) => {
        built.push(m);
        // Someone used nonce 9 and 10 in between: the chain is at 11 now.
        world.nonce = 11n;
        return TX;
      },
    });
    const { hash } = await run(j, io);
    expect(hash).toBe(HASH);
    expect(calls.signed.map((s) => s.nonce)).toEqual([9n, 10n, 11n, 12n]);
    expect(built).toHaveLength(2);
    expect(calls.sent).toHaveLength(1);
  });
});

describe("the adapter step says what it allows (B:L-20, A:H677)", () => {
  it("names Morpho's adapter and how long it lasts", () => {
    const step = planSteps({ authorizeNonce: 0n, submitLabel: "x" }).find((s) => s.id === "authorize")!;
    expect(step.label).toBe("Allow Morpho's adapter");
    expect(step.hint).toBe("Free signature. Covers your Morpho positions until you turn it off.");
  });
});

describe("a transaction the wallet cancels or replaces isn't shown as done (2026-10-29 S-05)", () => {
  const SENT = `0x${"ab".repeat(32)}` as Hash;
  const OTHER = `0x${"cd".repeat(32)}` as Hash;
  const hex = (n: bigint | number) => `0x${n.toString(16)}`;
  const txObj = (hash: Hash, to: string, input: string, blockNumber: string | null) => ({
    hash, from: user, to, input, value: "0x0", nonce: "0x5", gas: "0x186a0", gasPrice: "0x1", type: "0x0",
    blockNumber, blockHash: blockNumber ? `0x${"11".repeat(32)}` : null, transactionIndex: blockNumber ? "0x0" : null,
    chainId: hex(46630), v: "0x1b", r: `0x${"22".repeat(32)}`, s: `0x${"33".repeat(32)}`,
  });

  /** A node where the sent open never lands and `replacement` takes its nonce (the audit's poc-web/replaced.test.ts). */
  function node(replacement: { to: string; input: string }) {
    return createPublicClient({
      pollingInterval: 10,
      transport: custom({
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          const p = (params ?? []) as unknown[];
          if (method === "eth_chainId") return hex(46630);
          if (method === "eth_blockNumber") return hex(16);
          if (method === "eth_getTransactionByHash") return p[0] === SENT ? txObj(SENT, account, TX.data, null) : null;
          if (method === "eth_getTransactionReceipt") {
            if (p[0] !== OTHER) return null;
            return {
              transactionHash: OTHER, transactionIndex: "0x0", blockHash: `0x${"11".repeat(32)}`, blockNumber: hex(16),
              from: user, to: replacement.to, cumulativeGasUsed: "0x5208", gasUsed: "0x5208", effectiveGasPrice: "0x1",
              contractAddress: null, logs: [], logsBloom: `0x${"00".repeat(256)}`, status: "0x1", type: "0x0",
            };
          }
          if (method === "eth_getBlockByNumber") {
            return {
              number: hex(16), hash: `0x${"11".repeat(32)}`, parentHash: `0x${"00".repeat(32)}`, timestamp: "0x6a000000",
              nonce: "0x0", difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x5208", miner: user, extraData: "0x",
              baseFeePerGas: "0x1", logsBloom: `0x${"00".repeat(256)}`, transactionsRoot: `0x${"00".repeat(32)}`,
              stateRoot: `0x${"00".repeat(32)}`, receiptsRoot: `0x${"00".repeat(32)}`, sha3Uncles: `0x${"00".repeat(32)}`,
              size: "0x1", totalDifficulty: "0x0", uncles: [], mixHash: `0x${"00".repeat(32)}`,
              transactions: [txObj(OTHER, replacement.to, replacement.input, hex(16))],
            };
          }
          throw new Error(`unexpected ${method}`);
        },
      }),
    });
  }

  async function runOver(replacement: { to: string; input: string }) {
    const { client, io } = setup();
    const real = makeIo({} as never, 46630, node(replacement) as never, user);
    let confirmed = 0;
    const result = await run(job(client, { onConfirmed: () => void confirmed++ }), { ...io, send: async () => SENT, receipt: real.receipt });
    return { ...result, confirmed };
  }

  it("fails a trade the wallet cancelled (a 0-value transfer to itself), and records nothing", async () => {
    const { hash, steps, confirmed } = await runOver({ to: user, input: "0x" });
    expect(hash).toBeNull();
    expect(steps.at(-1)).toMatchObject({ id: "submit", status: "error", error: "Cancelled in your wallet." });
    expect(confirmed).toBe(0);
  });

  it("fails one another transaction replaced", async () => {
    const { hash, steps, confirmed } = await runOver({ to: d.morpho, input: "0x5678" });
    expect(hash).toBeNull();
    expect(steps.at(-1)).toMatchObject({ status: "error", error: "Replaced by another transaction in your wallet." });
    expect(confirmed).toBe(0);
  });

  it("follows a sped-up one (the same call), linking the hash that landed", async () => {
    const { hash, steps, confirmed } = await runOver({ to: account, input: TX.data });
    expect(hash).toBe(OTHER);
    expect(steps.at(-1)).toMatchObject({ status: "done", hash: OTHER });
    expect(confirmed).toBe(1);
  });

  it("refuses the same way for the order cancel and the faucet", () => {
    expect(() => assertNotReplaced("cancelled")).toThrow("Cancelled in your wallet.");
    expect(() => assertNotReplaced("replaced")).toThrow("Replaced by another transaction in your wallet.");
    expect(() => assertNotReplaced("repriced")).not.toThrow();
    expect(() => assertNotReplaced(undefined)).not.toThrow();
  });
});

describe("every wallet prompt comes from the job's user (2026-10-29 S-06)", () => {
  const B = getAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");

  /** wagmi's state with `connected` as the connection's account, and what the wallet was asked to send or sign. */
  function wallet(connected: Address) {
    const asked: { method: string; from?: string }[] = [];
    const provider = {
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        if (method === "eth_chainId") return "0xb626";
        if (method === "eth_sendTransaction") {
          asked.push({ method, from: (params![0] as { from: string }).from });
          return HASH;
        }
        if (method === "eth_signTypedData_v4") {
          asked.push({ method, from: params![0] as string });
          return `0x${"11".repeat(32)}${"22".repeat(32)}1b`;
        }
        throw new Error(method);
      },
    };
    const connector = { id: "injected", uid: "c1", getChainId: async () => 46630, getProvider: async () => provider, getAccounts: async () => [connected] };
    const config = {
      chains: [{ id: 46630, name: "rh" }],
      state: { current: "c1", status: "connected", connections: new Map([["c1", { accounts: [connected], chainId: 46630, connector }]]) },
    };
    return { asked, config };
  }

  // A first trade: no account yet, so it goes to the factory's createAndCall, which opens on the sender's account.
  const firstTrade = (client: unknown) => job(client, { build: () => ({ to: d.accounts!.factory, data: "0x1234" }) });
  const receipts = { waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 1n }) };

  it("stops with a plain message when the wallet switched accounts after Submit, and sends nothing", async () => {
    const { asked, config } = wallet(B);
    const { client } = setup();
    const { hash, steps } = await run(firstTrade(client), makeIo(config as never, 46630, receipts as never, user));
    expect(hash).toBeNull();
    expect(steps.at(-1)).toMatchObject({ status: "error", error: "Your wallet switched accounts. Switch back to 0x48b8…9cF7." });
    expect(asked).toEqual([]);
  });

  it("asks for a signature only from the job's user", async () => {
    const { asked, config } = wallet(B);
    const { client } = setup();
    const { steps } = await run(job(client, { move: { authorized: account, nonce: 5n } }), makeIo(config as never, 46630, receipts as never, user));
    expect(steps.find((s) => s.id === "move")).toMatchObject({ status: "error" });
    expect(asked).toEqual([]);
  });

  it("pins each wallet call to that account, so wagmi refuses another", async () => {
    const { asked, config } = wallet(B);
    await expect(makeIo(config as never, 46630, receipts as never, user).send(TX, 100_000n)).rejects.toThrow(/not found/i);
    expect(asked).toEqual([]);
    // Connected with the job's user, the same job goes out from it.
    const same = wallet(user);
    const { client } = setup();
    const { hash } = await run(firstTrade(client), makeIo(same.config as never, 46630, receipts as never, user));
    expect(hash).toBe(HASH);
    expect(same.asked.map((a) => ({ ...a, from: a.from?.toLowerCase() }))).toEqual([{ method: "eth_sendTransaction", from: user.toLowerCase() }]);
  });
});

describe("a whole close clears the swap router first when something is parked there (2026-10-29 final F-02)", () => {
  const SWEEP: TxRequest = { to: d.uniswap.universalRouter, data: "0x5555" };
  const sweepOf = (tx: () => Promise<TxRequest | null>) => ({ label: "Clear the swap route", hint: "NVDA left there comes to you.", tx });
  /** Runs a job, adding a step it reports that isn't listed yet before the main one, as the app's runner does. */
  async function runAdding(j: TxJob, io: TxIo) {
    let steps: TxStep[] = planSteps(j);
    const patch = (id: TxStep["id"], p: Partial<TxStep>) => {
      if (!steps.some((s) => s.id === id)) steps = [...steps.slice(0, -1), { id, label: "", hint: "", status: "todo", ...p }, steps[steps.length - 1]!];
      else steps = steps.map((s) => (s.id === id ? { ...s, ...p } : s));
    };
    const hash = await runJob(j, io, patch);
    return { hash, steps };
  }

  it("sends the sweep and waits for it before building and sending the close", async () => {
    const { calls, client, io } = setup();
    let sentBeforeBuild = -1;
    const j = job(client, {
      sweep: sweepOf(async () => SWEEP),
      build: () => {
        sentBeforeBuild = calls.sent.length;
        return TX;
      },
    });
    const { hash, steps } = await runAdding(j, io);
    expect(hash).toBe(HASH);
    expect(calls.sent).toEqual([SWEEP, TX]);
    expect(sentBeforeBuild).toBe(1);
    expect(steps.map((s) => [s.id, s.status])).toEqual([
      ["sweep", "done"],
      ["submit", "done"],
    ]);
    expect(steps[0]!.label).toBe("Clear the swap route");
  });

  it("adds no step and sends nothing more when the router holds none", async () => {
    const { calls, client, io } = setup();
    const { steps } = await runAdding(job(client, { sweep: sweepOf(async () => null) }), io);
    expect(calls.sent).toEqual([TX]);
    expect(steps.map((s) => s.id)).toEqual(["submit"]);
  });

  it("sends nothing when the router's balance can't be read", async () => {
    const { calls, client, io } = setup();
    const { hash, steps } = await runAdding(
      job(client, {
        sweep: sweepOf(async () => {
          throw new Error("HTTP request failed. Status: 503");
        }),
      }),
      io,
    );
    expect(hash).toBeNull();
    expect(calls.sent).toEqual([]);
    expect(steps.at(-1)).toMatchObject({ id: "submit", status: "error", error: "Network didn't respond. Try again." });
  });

  it("lists a step the runner adds once it's needed just before the main one", async () => {
    const { patchSteps } = await import("./tx");
    const steps = planSteps({ approve: { token: user, symbol: "USDG", amount: 1n, unlimited: false, spender: user }, submitLabel: "Close" });
    const next = patchSteps(steps, "sweep", { label: "Clear the swap route", hint: "x", status: "wallet" });
    expect(next.map((s) => s.id)).toEqual(["approve", "sweep", "submit"]);
    expect(patchSteps(next, "sweep", { status: "done" })[1]).toMatchObject({ id: "sweep", status: "done", label: "Clear the swap route" });
    // A patch with no label for a step that isn't there changes nothing.
    expect(patchSteps(steps, "sweep", { status: "done" })).toEqual(steps);
  });
});

describe("each sent transaction is reported, so a reload can still show it pending", () => {
  it("reports every send with its step, and settles it only once a receipt comes back", async () => {
    const { client, io } = setup({ receipts: [new WaitForTransactionReceiptTimeoutError({ hash: HASH }), "success", "success"] });
    const approve = { token: d.usdg, symbol: "USDG", amount: 1n, unlimited: false, spender: account };
    const log: string[] = [];
    await run(job(client, { approve }), io, {
      onSent: (id) => log.push(`sent ${id}`),
      onSettled: () => log.push("settled"),
      onPending: () => log.push("slow"),
    });
    expect(log).toEqual(["sent approve", "slow", "settled", "sent submit", "settled"]);
  });

  it("settles a reverted one too", async () => {
    const { client, io } = setup({ receipts: ["reverted"] });
    let settled = 0;
    await run(job(client), io, { onSettled: () => settled++ });
    expect(settled).toBe(1);
  });
});
