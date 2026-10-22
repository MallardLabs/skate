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
import { createPublicClient, custom, encodeErrorResult, getAddress, WaitForTransactionReceiptTimeoutError, type CallParameters, type Hash, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { makeIo, planSteps, runJob, type TxIo, type TxJob, type TxStep } from "./tx";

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
async function run(j: TxJob, io: TxIo, hooks: { onPending?: () => void } = {}) {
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
    const real = makeIo({ getClient: () => chain } as never, 46630, chain as never);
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
    const real = makeIo({ getClient: () => chain } as never, 46630, chain as never);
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
