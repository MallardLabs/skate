/**
 * A live chunk order on an account from an older skate9 version stays in the island at a release (2026-10-29 S-17):
 * the keeper stops filling it, but its deposit stays reserved until it's cancelled or expires, so it shows as paused,
 * says why, and offers Cancel on that account.
 */
import { accountAbiFor, cancelOrderTx, deployments, getMarket, holdersOf } from "@skate/sdk";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { decodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { orderSub } from "../components/island/ChunkIsland";
import { snapAt } from "../components/trade/world.testkit";
import { endedHow, endedOrder, LEGACY_ORDER_WHY, legacyIsland, orderState, readLegacyOrders, toIsland, type IslandSnap } from "./orders";
import { FILLS_UNKNOWN } from "./skate";

const d = deployments[46630]!;
const nvda = getMarket(d, "NVDA");
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const refs = holdersOf(d, owner);
const v9 = refs.find((r) => r.role === "previous")!;

/** A chain where only the v9 account is deployed, with one order 3 of 10 chunks in. */
function chain() {
  const read: { address: string; version?: number }[] = [];
  const order = {
    market: nvda.params,
    loanLeft: 700n * 10n ** 6n,
    borrowLeft: 1_400n * 10n ** 6n,
    chunksLeft: 7,
    chunksTotal: 10,
    maxOracleDeviationBps: 60,
    minInterval: 50,
    lastFill: 1_790_000_000,
    deadline: 1_790_259_200,
    maxLtv: 600_000_000_000_000_000n,
    feeBps: 10,
    collateralAfter: 10n ** 19n,
    guard: 1,
  };
  return {
    read,
    client: {
      getCode: async ({ address }: { address: Address }) => (address === v9.address ? "0x01" : "0x"),
      readContract: async ({ address, abi }: { address: Address; abi: unknown }) => {
        read.push({ address, version: abi === accountAbiFor(9) ? 9 : undefined });
        return [[nvda.id], [order]];
      },
    },
  };
}

describe("older accounts' live orders (2026-10-29 S-17)", () => {
  it("reads them with each account's own version, and shows them paused with why and Cancel", async () => {
    const { client, read } = chain();
    const held = await readLegacyOrders(client as never, d, owner);
    expect(held).toHaveLength(1);
    expect(held[0]!.account).toBe(v9.address);
    expect(read).toEqual([{ address: v9.address, version: 9 }]);

    const [o] = legacyIsland(held);
    expect(o).toMatchObject({ account: v9.address, legacy: true, status: "paused", why: LEGACY_ORDER_WHY, filled: 3, total: 10 });
    // Cancel goes to that account (cancelOrder has one selector on every version with orders).
    const tx = cancelOrderTx(o!.account, o!.market);
    expect(tx.to).toBe(v9.address);
    expect(decodeFunctionData({ abi: accountAbiFor(9), data: tx.data }).functionName).toBe("cancelOrder");
  });

  it("leaves out the current account, the wallet, and accounts too old for orders, and fails a read it couldn't make", async () => {
    const { client } = chain();
    const failing = { ...client, readContract: async () => Promise.reject(new Error("HTTP request failed")) };
    await expect(readLegacyOrders(failing as never, d, owner)).rejects.toThrow("HTTP request failed");
    const asked: string[] = [];
    await readLegacyOrders({ ...client, getCode: async ({ address }: { address: Address }) => (asked.push(address), "0x") } as never, d, owner);
    const expected = refs.filter((r) => (r.role === "previous" || r.role === "older") && r.version! >= 7).map((r) => r.address);
    expect(asked).toEqual(expected);
    expect(asked).not.toContain(refs.find((r) => r.role === "current")!.address);
  });
});

describe("an order that left the live list (2026-10-29 S-02)", () => {
  const ended = (chunksLeft: bigint, refunded: bigint) => ({
    getBlockNumber: async () => 1_000n,
    getLogs: async () => [{ args: { id: nvda.id, chunksLeft, refunded } }],
  });

  it("reads a pool change's or a delisting's end as stopped, with the deposit that came back", async () => {
    expect(await endedHow(ended(7n, 200n * 10n ** 6n) as never, v9.address, nvda)).toEqual({ how: "stopped", refunded: 200 });
    expect(await endedHow(ended(0n, 0n) as never, v9.address, nvda)).toEqual({ how: "done", refunded: null });
    const [o] = legacyIsland(await readLegacyOrders(chain().client as never, d, owner));
    expect(orderSub({ ...o!, status: "stopped", refunded: 200 }, 0)).toBe("Stopped at 3 of 10, $200.00 returned");
    expect(orderSub({ ...o!, status: "stopped", refunded: null }, 0)).toBe("Stopped at 3 of 10");
  });
});

/** A localStorage stand-in for node: `entries` is what's stored. */
function withStorage<T>(entries: Map<string, string>, f: () => T): T {
  const g = globalThis as { localStorage?: unknown };
  const before = g.localStorage;
  g.localStorage = {
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, v: string) => void entries.set(k, v),
    removeItem: (k: string) => void entries.delete(k),
  };
  try {
    return f();
  } finally {
    g.localStorage = before;
  }
}

const live = {
  market: nvda,
  loanLeft: 100_000_000n,
  borrowLeft: 100_000_000n,
  chunksLeft: 2,
  chunksTotal: 3,
  maxOracleDeviationBps: 60,
  minInterval: 50,
  lastFill: 1_790_000_000,
  deadline: 1_790_259_200,
  maxLtv: 5n * 10n ** 17n,
  feeBps: 10,
};

describe("stored order details are shape-checked (2026-10-29 final F-07)", () => {
  const key = `skate9:order:${owner.toLowerCase()}:${nvda.id.toLowerCase()}`;
  const good = { symbol: "NVDA", lev: 2, chunks: 3, saving: "1500000", placedAt: 1_790_000_000_000 };

  it("shows the app's own entry", () => {
    const o = withStorage(new Map([[key, JSON.stringify(good)]]), () => toIsland(live, owner, false, null));
    expect(o).toMatchObject({ lev: 2, saving: 1.5 });
  });

  it("drops an entry that isn't the app's own shape, and never throws while the island renders", () => {
    const bad = [
      "{",
      "null",
      "[]",
      '"NVDA"',
      JSON.stringify({ ...good, saving: "1.5" }),
      JSON.stringify({ ...good, saving: 15 }),
      JSON.stringify({ ...good, lev: "2" }),
      JSON.stringify({ ...good, lev: null }),
      JSON.stringify({ ...good, chunks: "3" }),
      JSON.stringify({ lev: 2 }),
    ];
    for (const raw of bad) {
      const stored = new Map([[key, raw]]);
      const o = withStorage(stored, () => toIsland(live, owner, false, null));
      expect(o.lev, raw).toBeNull();
      expect(o.saving, raw).toBeNull();
      expect(stored.has(key), raw).toBe(false);
    }
  });
});

describe("the island's amounts and times (2026-10-29 final D-07, D-19)", () => {
  it("scales amounts by the loan token's own decimals", () => {
    const loan18 = { ...nvda, loan: { ...nvda.loan, decimals: 18 } };
    const o = toIsland({ ...live, market: loan18, loanLeft: 100n * 10n ** 18n, borrowLeft: 100n * 10n ** 18n }, owner, false, null);
    expect(o.totalUsd).toBe(300);
    expect(o.filledUsd).toBe(100);
  });

  it("spaces the chunks left by the order's own interval when it's longer than a keeper run", () => {
    const o = toIsland({ ...live, minInterval: 120, chunksLeft: 3 }, owner, false, null);
    expect(o.nextAt).toBe(live.lastFill + 120);
    expect(o.doneAt).toBe(live.lastFill + 120 + 2 * 120);
  });
});

describe("an older account's read that fails keeps the last good state (2026-10-29 final F-13)", () => {
  it("fails the read instead of answering 'no orders', so the query keeps its last answer", async () => {
    const { client } = chain();
    let fail = false;
    const flaky = { ...client, readContract: async (a: never) => (fail ? Promise.reject(new Error("HTTP request failed")) : client.readContract(a)) };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const obs = new QueryObserver(qc, { queryKey: ["legacy-orders"], queryFn: () => readLegacyOrders(flaky as never, d, owner) });
    const stop = obs.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(obs.getCurrentResult().data).toHaveLength(1));
      fail = true;
      await obs.refetch();
      expect(obs.getCurrentResult().isError).toBe(true);
      expect(legacyIsland(obs.getCurrentResult().data!)).toMatchObject([{ status: "paused", filled: 3, total: 10 }]);
    } finally {
      stop();
      qc.clear();
    }
  });

  it("reads a recent end through an RPC that answers only a short span of logs (round 3)", async () => {
    // Base Sepolia's public RPC answers at most 200 blocks; Robinhood Chain's answers 10M.
    const limited = (chainId: number, span: bigint, endedAt: bigint) => {
      const asked: [bigint, bigint][] = [];
      const client = {
        chain: { id: chainId },
        getBlockNumber: async () => 10_000_000n,
        getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
          asked.push([fromBlock, toBlock]);
          if (toBlock - fromBlock > span) throw new Error("block range too large");
          return fromBlock <= endedAt && endedAt <= toBlock ? [{ args: { id: nvda.id, chunksLeft: 0n, refunded: 0n } }] : [];
        },
      };
      return { client, asked };
    };
    // Seen within the keeper's minute: the short look-back finds it on every RPC.
    const base = limited(84532, 200n, 10_000_000n - 20n);
    expect(await endedHow(base.client as never, v9.address, nvda)).toEqual({ how: "done", refunded: null });
    expect(base.asked[0]![1] - base.asked[0]![0]).toBeLessThanOrEqual(200n);
    // Ended longer ago (a tab in the background): the wider look-back finds it where the RPC answers it.
    const rh = limited(46630, 10_000_000n, 10_000_000n - 20_000n);
    expect(await endedHow(rh.client as never, v9.address, nvda)).toEqual({ how: "done", refunded: null });
    // And where it doesn't, that read failing is unknown.
    const old = limited(84532, 200n, 10_000_000n - 20_000n);
    expect(await endedHow(old.client as never, v9.address, nvda)).toEqual({ how: "unknown", refunded: null });
  });

  it("reads an order with no OrderEnded, or a log read that fails, as ended, not done", async () => {
    const none = { getBlockNumber: async () => 1_000_000n, getLogs: async () => [] };
    const failing = { getBlockNumber: async () => 1_000_000n, getLogs: async () => Promise.reject(new Error("query exceeds max block range")) };
    expect(await endedHow(none as never, v9.address, nvda)).toEqual({ how: "unknown", refunded: null });
    expect(await endedHow(failing as never, v9.address, nvda)).toEqual({ how: "unknown", refunded: null });
    const [o] = legacyIsland(await readLegacyOrders(chain().client as never, d, owner));
    const shown = endedOrder(o!, { how: "unknown", refunded: null });
    expect(shown).toMatchObject({ status: "ended", filled: 3, total: 10, nextAt: null, doneAt: null });
    expect(orderSub(shown, 0)).toBe("Ended at 3 of 10");
  });
});

describe("the island says when it can't tell why fills wait (2026-10-29 final F-10, F-06, F-05)", () => {
  const keeper = { sessionClosed: false, sequencer: null };
  const guard = snapAt(10).guard!;
  const snap: IslandSnap = { openCheck: "ok", priceStale: false, guard: { ...guard, session: false }, guardUnknown: false };

  it("fills on a market it has read, with nothing holding them", () => {
    expect(orderState(live, snap, { keeper, snapsRead: true, calendar: undefined, nowS: 1_790_000_000 })).toEqual({ paused: false, why: null });
  });

  it("says so when the market's snapshot, guard or price check couldn't be read", () => {
    const at = { keeper, snapsRead: true, calendar: undefined, nowS: 1_790_000_000 };
    expect(orderState(live, undefined, at)).toEqual({ paused: true, why: "Couldn't check this market right now." });
    expect(orderState(live, { ...snap, guard: null, guardUnknown: true }, at)).toEqual({ paused: true, why: "Couldn't check this market's hours." });
    expect(orderState(live, { ...snap, openCheck: "unknown" }, at)).toEqual({ paused: true, why: "Couldn't check the price." });
    // A definite answer from the chain says what it is (2026-10-29 final N-4).
    expect(orderState(live, { ...snap, openCheck: "pool" }, at)).toEqual({ paused: true, why: "Pool is far under the price." });
    expect(orderState(live, { ...snap, openCheck: "refused" }, at)).toEqual({ paused: true, why: "Price check says no for now." });
    // While the snapshots are still loading, nothing is unknown yet.
    expect(orderState(live, undefined, { ...at, snapsRead: false })).toEqual({ paused: false, why: null });
  });

  it("on a closed stock market, says when the order ends before it opens", () => {
    const sat = Date.UTC(2027, 0, 16, 1, 30) / 1000; // MLK weekend: closed Saturday 00:00 to Tuesday 02:00 UTC
    const calendar = { closures: [{ from: Date.UTC(2027, 0, 16) / 1000, until: Date.UTC(2027, 0, 19, 2) / 1000 }], calendarEnd: Date.UTC(2027, 11, 25, 2) / 1000 };
    const stock: IslandSnap = { ...snap, guard: { ...guard, session: true } };
    const at = { keeper: { sessionClosed: true, sequencer: null }, snapsRead: true, calendar, nowS: sat };
    expect(orderState({ ...live, deadline: sat + 3 * 86_400 }, stock, at).why).toBe("Ends before the market opens. Cancel to free the deposit.");
    // One that outlives it says when the factory lets fills land again: Tuesday 02:00 UTC (2026-10-29 final N-13).
    expect(orderState({ ...live, deadline: sat + 4 * 86_400 }, stock, at).why).toBe("Fills resume in 3d 0h.");
    // Without the calendar it can't count down.
    expect(orderState({ ...live, deadline: sat + 4 * 86_400 }, stock, { ...at, calendar: undefined }).why).toBe("Fills resume when the market opens.");
  });

  it("says when the keeper's holds couldn't be checked: the sequencer anywhere, the session on a stock market", () => {
    const at = { snapsRead: true, calendar: undefined, nowS: 1_790_000_000 };
    const stock: IslandSnap = { ...snap, guard: { ...guard, session: true } };
    expect(orderState(live, snap, { ...at, keeper: { ...keeper, sequencerUnknown: true } })).toEqual({ paused: false, why: FILLS_UNKNOWN });
    expect(orderState(live, stock, { ...at, keeper: { sessionClosed: null, sequencer: null, sessionUnknown: true } })).toEqual({ paused: false, why: FILLS_UNKNOWN });
    // A market without exchange hours doesn't wait on the session.
    expect(orderState(live, snap, { ...at, keeper: { sessionClosed: null, sequencer: null, sessionUnknown: true } })).toEqual({ paused: false, why: null });
  });
});
