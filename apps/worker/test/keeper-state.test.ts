import { deployments, nextChunkSwapIn, oracleAmountOut, type ChunkOrder } from '@skate/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { BACKOFF_S, backoffKey, canBack, planFill, pruneBackoff, toChunkOrders } from '../src/chunks/run';
import { DOWN_KEY, RESUMED_KEY, SEQUENCER_GRACE_MS, sequencerGate } from '../src/chunks/sequencer';
import { keeperStore, nextStart, pageOrder, rotateStart } from '../src/state';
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

describe('sequencer gate', () => {
  const T = 1_791_780_000_000;
  const block = (lagS: number, nowMs = T) => Math.floor(nowMs / 1000) - lagS;

  it('fills while blocks keep up with the clock', async () => {
    const store = keeperStore({ KEEPER: asKv(fakeKv(() => T)) });
    expect(await sequencerGate(store, block(30), T)).toEqual({ fill: true, down: false });
  });

  it('treats a block more than 5 minutes behind as down, then pauses fills for an hour after it resumes', async () => {
    let now = T;
    const kv = fakeKv(() => now);
    const store = keeperStore({ KEEPER: asKv(kv) });
    expect(await sequencerGate(store, block(301, now), now)).toMatchObject({ fill: false, down: true, reason: 'sequencer 5 min behind' });
    expect(await store.get(DOWN_KEY)).toBe(T);

    now = T + 20 * 60_000;
    expect(await sequencerGate(store, block(1_500, now), now)).toMatchObject({ fill: false, down: true });
    expect(await store.get(DOWN_KEY)).toBe(T); // first sighting kept

    now = T + 30 * 60_000;
    expect(await sequencerGate(store, block(2, now), now)).toEqual({ fill: false, down: false, reason: 'sequencer just resumed' });
    expect(await store.get(RESUMED_KEY)).toBe(now);
    expect(await store.get(DOWN_KEY)).toBeNull();
    const resumedAt = now;

    now = resumedAt + 30 * 60_000;
    expect(await sequencerGate(store, block(2, now), now)).toEqual({ fill: false, down: false, reason: 'sequencer resumed 30 min ago' });

    now = resumedAt + SEQUENCER_GRACE_MS;
    expect(await sequencerGate(store, block(2, now), now)).toEqual({ fill: true, down: false });
  });

  it('works on the cache without KV', async () => {
    const store = keeperStore({});
    expect((await sequencerGate(store, block(600), T)).down).toBe(true);
    expect((await sequencerGate(store, block(1, T + 60_000), T + 60_000)).fill).toBe(false);
    expect(await store.get(RESUMED_KEY)).toBe(T + 60_000);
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
  };

  it('keeps listed markets only, so an unlisted order costs the run nothing', () => {
    const orders = toChunkOrders(d, [listed.id, `0x${'ee'.repeat(32)}`], [raw, raw]);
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
    const b = { [key]: 1_000 + BACKOFF_S };
    expect(pruneBackoff(b, 1_000)).toEqual(b);
    expect(pruneBackoff(b, 1_000 + BACKOFF_S)).toEqual({});
  });
});

describe('chunk fills after the trade fee', () => {
  const market = deployments[46630]!.markets.find((m) => m.symbol === 'NVDA')!;
  const oraclePrice = 200n * 10n ** 24n;
  const usdg = (n: number) => BigInt(n) * 10n ** 6n;
  const order = (loanLeft: bigint, borrowLeft: bigint, maxLtv = 0n): ChunkOrder => ({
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
    const plan = await planFill(quoter, order(usdg(1_000), usdg(1_000)), { market, oraclePrice, tradeFeeBps: 10 }, position);
    // 2,000 USDG put in, 2 USDG fee: 1,998 swapped.
    expect(quoter.asked).toEqual([usdg(1_998)]);
    const fair = oracleAmountOut(usdg(1_998), oraclePrice, 'buyCollateral');
    // The route is told the swapped amount too: the vault router spends exactly that.
    expect(plan).toEqual({ minOut: (fair * 9_970n) / 10_000n, swapIn: usdg(1_998) });
  });

  it('quotes the whole chunk with no fee', async () => {
    const quoter = fakeQuoter();
    await planFill(quoter, order(usdg(1_000), usdg(1_000)), { market, oraclePrice, tradeFeeBps: 0 }, position);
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
    expect(await planFill(quoter, o, { ...snap, tradeFeeBps: 10 }, backing)).toEqual({ wait: 'over the LTV ceiling' });
    expect(quoter.asked).toEqual([]);
  });
});
