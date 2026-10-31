import { chunkOrdersFrom, deployments, nextChunkSwapIn, oracleAmountOut, type ChunkOrder } from '@skate/sdk';
import type { Address, PublicClient } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import {
  BACKOFF_S,
  backingOff,
  backoffKey,
  canBack,
  planFill,
  pruneBackoff,
  readOrderPositions,
  strike,
  WAIT_BACKOFF_S,
  type Backoff,
} from '../src/chunks/run';
import { gateFromState, SEQUENCER_KEY, sequencerGate } from '../src/chunks/sequencer';
import { keeperStore, nextEntry, nextStart, pageOrder, rotateStart } from '../src/state';
import { asKv, fakeKv } from './fake-kv';

afterEach(() => clearMemoryCache());

describe('keeper store', () => {
  it('keeps JSON in KV when KEEPER is bound', async () => {
    const kv = fakeKv();
    const store = keeperStore({ KEEPER: asKv(kv) });
    expect(store.durable).toBe(true);
    await store.put('a', { n: 1 });
    expect(await store.get('a')).toEqual({ n: 1 });
    await store.delete('a');
    expect(await store.get('a')).toBeNull();
  });

  it('falls back to the cache without the binding', async () => {
    const store = keeperStore({});
    expect(store.durable).toBe(false);
    await store.put('b', 5);
    expect(await store.get('b')).toBe(5);
    await store.delete('b');
    expect(await store.get('b')).toBeNull();
  });
});

describe('rotating scans', () => {
  it('starts at the saved page while it is still in range', () => {
    expect(rotateStart(null, 5)).toBe(0);
    expect(rotateStart(3, 5)).toBe(3);
    expect(rotateStart(5, 5)).toBe(0);
    expect(rotateStart(-1, 5)).toBe(0);
    expect(rotateStart(1.5, 5)).toBe(0);
  });

  it('visits every page once, wrapping around', () => {
    expect(pageOrder(2, 4)).toEqual([2, 3, 0, 1]);
    expect(pageOrder(0, 1)).toEqual([0]);
    expect(pageOrder(0, 0)).toEqual([]);
  });

  it('picks up where the budget ran out, and never sticks on a page that eats the whole budget', () => {
    expect(nextStart(1, 3, 5)).toBe(3);
    expect(nextStart(1, 1, 5)).toBe(2);
    expect(nextStart(4, null, 5)).toBe(0);
    expect(nextStart(0, null, 1)).toBe(0);
    expect(nextStart(0, null, 0)).toBe(0);
  });

  it('a poisoned first page cannot starve the rest', () => {
    // Page 0 always eats the budget. Every page is still reached within a few runs.
    const reached = new Set<number>();
    let start = 0;
    for (let run = 0; run < 4; run++) {
      const order = pageOrder(start, 4);
      let stopped: number | null = null;
      for (const p of order) {
        reached.add(p);
        if (p === 0) {
          stopped = p;
          break;
        }
      }
      start = nextStart(start, stopped, 4);
    }
    expect([...reached].sort()).toEqual([0, 1, 2, 3]);
  });
});

describe('sequencer gate (B:L-28, B:NV-10, A:H629)', () => {
  const T = 1_791_780_000_000;
  /** A head `lagS` behind the clock at `nowMs`, at block `n`. */
  const head = (lagS: number, nowMs = T, n = 1_000_000n) => ({ number: n, timestamp: Math.floor(nowMs / 1000) - lagS });
  const kvStore = (clock: () => number) => {
    const kv = fakeKv(clock);
    return { kv, store: keeperStore({ KEEPER: asKv(kv) }) };
  };

  it('fills while blocks keep up with the clock', async () => {
    const { store } = kvStore(() => T);
    expect(await sequencerGate(store, [head(30)], T)).toEqual({ fill: true, down: false });
  });

  it("takes the newest head of every RPC: one that's behind doesn't stop fills", async () => {
    const { store } = kvStore(() => T);
    expect(await sequencerGate(store, [head(900), head(2)], T)).toEqual({ fill: true, down: false });
  });

  it('waits a run before calling the sequencer down on one RPC alone, and holds nothing when the next run is fine', async () => {
    let now = T;
    const { store } = kvStore(() => now);
    expect(await sequencerGate(store, [head(400, now)], now)).toMatchObject({ fill: false, down: false });
    now += 60_000;
    expect(await sequencerGate(store, [head(2, now)], now)).toEqual({ fill: true, down: false });
  });

  it('calls it down when every RPC is behind, then holds fills for an hour after it resumes, all in one key', async () => {
    let now = T;
    const { kv, store } = kvStore(() => now);
    expect(await sequencerGate(store, [head(301, now), head(400, now)], now)).toMatchObject({ fill: false, down: true, reason: 'sequencer 5 min behind' });
    now = T + 20 * 60_000;
    expect(await sequencerGate(store, [head(1_500, now)], now)).toMatchObject({ fill: false, down: true });
    now = T + 30 * 60_000;
    let block = 2_000_000n;
    expect(await sequencerGate(store, [head(2, now, block)], now)).toEqual({ fill: false, down: false, reason: 'sequencer just resumed' });
    const resumedAt = now;
    // A run a minute, six blocks a second.
    const minutesOn = async (n: number) => {
      let gate;
      for (let i = 0; i < n; i++) {
        now += 60_000;
        block += 360n;
        gate = await sequencerGate(store, [head(2, now, block)], now);
      }
      return gate;
    };
    expect(await minutesOn(30)).toEqual({ fill: false, down: false, reason: 'sequencer resumed 30 min ago' });
    expect(now - resumedAt).toBe(30 * 60_000);
    expect(await minutesOn(30)).toEqual({ fill: true, down: false });
    expect([...kv.store.keys()]).toEqual([SEQUENCER_KEY]);
  });

  it("holds fills after an outage no run saw, from the blocks the chain didn't make", async () => {
    let now = T;
    const { store } = kvStore(() => now);
    // Six blocks a second while the keeper watches.
    await sequencerGate(store, [head(1, now, 1_000_000n)], now);
    now += 60_000;
    await sequencerGate(store, [head(1, now, 1_000_360n)], now);
    // Twenty minutes with no run (every RPC failing), in which the chain made only ten minutes of blocks.
    now += 20 * 60_000;
    const gate = await sequencerGate(store, [head(1, now, 1_000_360n + 3_600n)], now);
    expect(gate).toMatchObject({ fill: false, down: false });
    expect(gate.reason).toContain('no blocks for about 10 min');
  });

  it("holds nothing after runs it missed while the chain kept making blocks", async () => {
    let now = T;
    const { store } = kvStore(() => now);
    await sequencerGate(store, [head(1, now, 1_000_000n)], now);
    now += 60_000;
    await sequencerGate(store, [head(1, now, 1_000_360n)], now);
    now += 20 * 60_000;
    expect(await sequencerGate(store, [head(1, now, 1_000_360n + 7_200n)], now)).toEqual({ fill: true, down: false });
  });

  it("can't tell with no RPC answering: no fills, nothing recorded", async () => {
    const { kv, store } = kvStore(() => T);
    expect(await sequencerGate(store, [], T)).toMatchObject({ fill: false, down: false });
    expect(kv.store.size).toBe(0);
  });

  it('works on the cache without KV', async () => {
    const store = keeperStore({});
    expect((await sequencerGate(store, [head(600), head(700)], T)).down).toBe(true);
    expect((await sequencerGate(store, [head(1, T + 60_000)], T + 60_000)).fill).toBe(false);
  });

  it('tells the status page what it would do now', () => {
    expect(gateFromState({ downSince: T }, T + 60_000)).toMatchObject({ fill: false, down: true });
    expect(gateFromState({ resumedAt: T }, T + 60_000)).toEqual({ fill: false, down: false, reason: 'sequencer resumed 1 min ago' });
    expect(gateFromState({}, T)).toEqual({ fill: true, down: false });
  });
});

describe('chunk orders from a liveOrders multicall', () => {
  const d = deployments[46630]!;
  const listed = d.markets[0]!;
  const raw = {
    loanLeft: 900n,
    borrowLeft: 1_800n,
    chunksLeft: 9,
    chunksTotal: 10,
    maxOracleDeviationBps: 100,
    minInterval: 60,
    lastFill: 1_000n,
    deadline: 2_000n,
    maxLtv: 10n ** 17n,
    feeBps: 10,
  };

  it('keeps listed markets only, so an unlisted order costs the run nothing', () => {
    const orders = chunkOrdersFrom(8, [[listed.id, `0x${'ee'.repeat(32)}`], [raw, raw]], d);
    expect(orders).toEqual([
      {
        market: listed,
        loanLeft: 900n,
        borrowLeft: 1_800n,
        chunksLeft: 9,
        chunksTotal: 10,
        maxOracleDeviationBps: 100,
        minInterval: 60,
        lastFill: 1_000,
        deadline: 2_000,
        maxLtv: 10n ** 17n,
        feeBps: 10,
        version: 8,
      },
    ]);
  });
});

describe('cheap orders cost the filler little (DOS-1 follow-up)', () => {
  const market = deployments[46630]!.markets.find((m) => m.symbol === 'NVDA')!;
  // 200 USDG per NVDA, at Morpho's 1e36 scale for 18-decimal collateral and 6-decimal USDG.
  const snap = { market, oraclePrice: 200n * 10n ** 24n };
  const usdg = (n: number) => BigInt(n) * 10n ** 6n;

  it('a few wei of collateral and a borrow-only chunk can never be backed', () => {
    const position = { collateral: 1n, debt: 0n };
    expect(canBack(position, snap, { maxLtv: 0n }, usdg(1_000), usdg(1_000))).toBe(false);
  });

  it('a real order with its deposit can', () => {
    const position = { collateral: 10n ** 18n, debt: usdg(100) };
    expect(canBack(position, snap, { maxLtv: 0n }, usdg(100), usdg(200))).toBe(true);
  });

  it("the order's own ceiling applies when tighter than the LLTV", () => {
    const position = { collateral: 10n ** 18n, debt: usdg(100) };
    expect(canBack(position, snap, { maxLtv: 10n ** 17n }, usdg(100), usdg(200))).toBe(false);
  });

  it('a failed order waits out its backoff, then is tried again', () => {
    const key = backoffKey('0x00000000000000000000000000000000000000Aa', market.id);
    const b: Backoff = {};
    strike(b, key, 1_000, true);
    expect(b[key]).toEqual({ until: 1_000 + BACKOFF_S, strikes: 1 });
    expect(backingOff(b, key, 1_000 + BACKOFF_S - 1)).toBe(true);
    expect(backingOff(b, key, 1_000 + BACKOFF_S)).toBe(false);
    // Strikes are kept for a while after the wait ends, then dropped.
    expect(pruneBackoff(b, 1_000 + BACKOFF_S)).toEqual(b);
    expect(pruneBackoff(b, 1_000 + 2 * BACKOFF_S)).toEqual({});
  });
});

describe('chunk order starvation (DOS-2)', () => {
  const d = deployments[46630]!;
  const market = d.markets.find((m) => m.symbol === 'NVDA')!;
  const account = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
  const order = (deadline = 10_000): ChunkOrder => ({
    market,
    loanLeft: 0n,
    borrowLeft: 1_000n,
    chunksLeft: 2,
    chunksTotal: 2,
    maxOracleDeviationBps: 0,
    minInterval: 30,
    lastFill: 0,
    deadline,
    maxLtv: 1n,
    feeBps: 10,
  });

  it('an order that keeps waiting is tried less and less often, up to the failure backoff', () => {
    const b: Backoff = {};
    const key = backoffKey(account(1), market.id);
    const waits: number[] = [];
    let now = 1_000;
    for (let i = 0; i < 5; i++) {
      strike(b, key, now);
      waits.push(b[key]!.until - now);
      now = b[key]!.until;
    }
    expect(waits).toEqual([WAIT_BACKOFF_S, 2 * WAIT_BACKOFF_S, 4 * WAIT_BACKOFF_S, BACKOFF_S, BACKOFF_S]);
    // Carried over a run's prune while it keeps waiting.
    expect(pruneBackoff(b, now)[key]!.strikes).toBe(5);
  });

  it('the cursor picks up at the account the budget ran out on, and stays put after a full pass', () => {
    expect(nextEntry(0, 40, 150)).toBe(40);
    expect(nextEntry(40, 40, 150)).toBe(41); // one account ate the whole budget
    expect(nextEntry(149, 149, 150)).toBe(0);
    expect(nextEntry(37, null, 150)).toBe(37);
    expect(nextEntry(0, null, 0)).toBe(0);
  });

  it('zombie orders at the front of a single page cannot keep the accounts after them from being reached', () => {
    // The audit's case: 150 accounts on one page, the first 50 with an order that can never fill, each costing a
    // quote; the budget covers 40 orders a run. Before, every run started at account 0 and stopped around account 40.
    const total = 150;
    const zombie = (i: number) => i < 50;
    const b: Backoff = {};
    const filled = new Set<number>();
    let start = rotateStart(null, total);
    let now = 1_000;
    for (let run = 0; run < 5; run++, now += 60) {
      let spent = 0;
      let stopped: number | null = null;
      for (let k = 0; k < total; k++) {
        const i = (start + k) % total;
        const key = backoffKey(account(i), market.id);
        if (zombie(i) ? backingOff(b, key, now) : filled.has(i)) continue;
        if (spent === 40) {
          stopped = i;
          break;
        }
        spent++;
        if (zombie(i)) strike(b, key, now);
        else filled.add(i);
      }
      start = nextEntry(start, stopped, total);
    }
    expect(filled.size).toBe(100);
  });

  it('reads every due order position in one multicall, and none for orders that are backing off or not due', async () => {
    const calls: { args: readonly unknown[] }[][] = [];
    const client = {
      multicall: async ({ contracts }: { contracts: { args: readonly unknown[] }[] }) => {
        calls.push(contracts);
        return contracts.map((c, i) =>
          i === 1 ? { status: 'failure', error: new Error('nope') } : { status: 'success', result: [0n, 5n, BigInt(c.args[1] === account(1) ? 7 : 9)] },
        );
      },
    } as unknown as Pick<PublicClient, 'multicall'>;
    const accounts = [account(1), account(2), account(3), account(4)];
    const live = [[order()], [order()], null, [order()]];
    const positions = await readOrderPositions(client, d, accounts, live, (a) => a !== account(4));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.map((c) => c.args)).toEqual([
      [market.id, account(1)],
      [market.id, account(2)],
    ]);
    expect(positions.get(backoffKey(account(1), market.id))).toEqual({ collateral: 7n, borrowShares: 5n });
    // A failed read leaves the order out: its fill fails and backs off.
    expect(positions.has(backoffKey(account(2), market.id))).toBe(false);
    expect(await readOrderPositions(client, d, accounts, live, () => false)).toEqual(new Map());
    expect(calls).toHaveLength(1);
  });
});

describe('chunk fills after the trade fee', () => {
  const market = deployments[46630]!.markets.find((m) => m.symbol === 'NVDA')!;
  const oraclePrice = 200n * 10n ** 24n;
  const usdg = (n: number) => BigInt(n) * 10n ** 6n;
  const order = (loanLeft: bigint, borrowLeft: bigint, maxLtv = 0n, feeBps = 10): ChunkOrder => ({
    market,
    loanLeft,
    borrowLeft,
    chunksLeft: 1,
    chunksTotal: 1,
    maxOracleDeviationBps: 100,
    minInterval: 0,
    lastFill: 0,
    deadline: 0,
    maxLtv,
    feeBps,
  });
  // Quotes the oracle amount and records what it was asked to swap.
  const fakeQuoter = () => {
    const asked: bigint[] = [];
    return {
      asked,
      quote: async (_pool: unknown, _tokenIn: unknown, amountIn: bigint) => {
        asked.push(amountIn);
        return oracleAmountOut(amountIn, oraclePrice, 'buyCollateral');
      },
    };
  };
  const position = { collateral: 10n ** 19n, debt: 0n };

  it('quotes and bounds the fill on what is swapped after the fee', async () => {
    const quoter = fakeQuoter();
    const plan = await planFill(quoter, order(usdg(1_000), usdg(1_000)), { market, oraclePrice, swapFeeBps: 5, tradeFeeBps: 10 }, position);
    // 2,000 USDG put in, 2 USDG fee: 1,998 swapped.
    expect(quoter.asked).toEqual([usdg(1_998)]);
    const fair = oracleAmountOut(usdg(1_998), oraclePrice, 'buyCollateral');
    // The route is told the swapped amount too: the vault router spends exactly that.
    expect(plan).toEqual({ minOut: (fair * 9_970n) / 10_000n, swapIn: usdg(1_998) });
  });

  it("charges the order's locked fee when the market's has risen since", async () => {
    const quoter = fakeQuoter();
    // Placed at 1 bp; the market now charges 10: 2,000 USDG put in, 0.2 USDG fee.
    await planFill(quoter, order(usdg(1_000), usdg(1_000), 0n, 1), { market, oraclePrice, swapFeeBps: 5, tradeFeeBps: 10 }, position);
    expect(quoter.asked).toEqual([usdg(2_000) - 200_000n]);
  });

  it("sizes a v11 fill on the order's own fee, after a cut or with a rise due (2026-10-29 final, round 3)", async () => {
    const snap = { market, oraclePrice, swapFeeBps: 5, tradeFeeBps: 10, nextFeeBps: 50, nextFeeFrom: 1_000 };
    const v11 = (feeBps: number): ChunkOrder => ({ ...order(usdg(1_000), usdg(1_000), 0n, feeBps), version: 11 });
    // 2,000 USDG put in at the order's 30 bps: 1,994 swapped, though 10 is in force and 50 is due by the deadline.
    const quoter = fakeQuoter();
    expect(await planFill(quoter, v11(30), snap, position, 1_300n)).toMatchObject({ swapIn: usdg(1_994) });
    expect(quoter.asked).toEqual([usdg(1_994)]);
    // Not due by the deadline, a schedule that couldn't be read, or no deadline: the same.
    expect(await planFill(fakeQuoter(), v11(30), snap, position, 999n)).toMatchObject({ swapIn: usdg(1_994) });
    const unread = { ...snap, nextFeeBps: null, nextFeeFrom: null };
    expect(await planFill(fakeQuoter(), v11(30), unread, position, 1_300n)).toMatchObject({ swapIn: usdg(1_994) });
    expect(await planFill(fakeQuoter(), v11(30), snap, position)).toMatchObject({ swapIn: usdg(1_994) });
    // A cap of 100 bps: 1,980.
    expect(await planFill(fakeQuoter(), v11(100), snap, position, 1_300n)).toMatchObject({ swapIn: usdg(1_980) });
  });

  it("sizes a fill before v11 on the fee in force, capped at the order's, as before", async () => {
    const snap = { market, oraclePrice, swapFeeBps: 5, tradeFeeBps: 10, nextFeeBps: 0, nextFeeFrom: 0 };
    for (const version of [10, undefined]) {
      const o = (feeBps: number): ChunkOrder => ({ ...order(usdg(1_000), usdg(1_000), 0n, feeBps), version });
      expect(await planFill(fakeQuoter(), o(30), snap, position, 1_300n)).toMatchObject({ swapIn: usdg(1_998) });
      expect(await planFill(fakeQuoter(), o(5), snap, position, 1_300n)).toMatchObject({ swapIn: usdg(1_999) });
    }
  });

  it('holds an older account\'s fill while a fee rise is due by its deadline, without a quote (2026-10-29 final N-3)', async () => {
    const snap = { market, oraclePrice, swapFeeBps: 5, tradeFeeBps: 10, nextFeeBps: 50, nextFeeFrom: 1_000 };
    for (const version of [10, undefined]) {
      const quoter = fakeQuoter();
      const o: ChunkOrder = { ...order(usdg(1_000), usdg(1_000), 0n, 100), version };
      expect(await planFill(quoter, o, snap, position, 1_300n)).toEqual({ wait: 'fee rise due', hold: true });
      expect(quoter.asked).toEqual([]);
      // Not due by the deadline: today's fee, as before.
      expect(await planFill(fakeQuoter(), o, snap, position, 999n)).toMatchObject({ swapIn: usdg(1_998) });
    }
  });

  it('quotes the whole chunk with no fee', async () => {
    const quoter = fakeQuoter();
    await planFill(quoter, order(usdg(1_000), usdg(1_000)), { market, oraclePrice, swapFeeBps: 5, tradeFeeBps: 0 }, position);
    expect(quoter.asked).toEqual([usdg(2_000)]);
  });

  it('counts the whole borrow as debt but only the net swap as collateral', async () => {
    // 5 NVDA (1,000 USDG) backing a 1,000 USDG borrow-only chunk at a 50% ceiling: exactly backed with no fee, short
    // once the fee comes off the swap.
    const o = order(0n, usdg(1_000), 5n * 10n ** 17n);
    const backing = { collateral: 5n * 10n ** 18n, debt: 0n };
    const snap = { market, oraclePrice };
    expect(canBack(backing, snap, o, usdg(1_000), usdg(1_000))).toBe(true);
    expect(canBack(backing, snap, o, usdg(1_000), nextChunkSwapIn(o, 10))).toBe(false);
    const quoter = fakeQuoter();
    expect(await planFill(quoter, o, { ...snap, swapFeeBps: 5, tradeFeeBps: 10 }, backing)).toEqual({ wait: 'over the LTV ceiling' });
    expect(quoter.asked).toEqual([]);
  });
});
