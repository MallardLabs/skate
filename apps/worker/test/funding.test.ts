import { beforeEach, describe, expect, it } from 'vitest';
import { MARKETS, parseAssets, SUPPORTED_ASSETS } from '../src/assets';
import { cached, clearMemoryCache, type WaitUntil } from '../src/cache';
import { historyAprs, venueFunding } from '../src/funding';
import { HOUR_MS } from '../src/funding/math';
import type { VenueAdapter } from '../src/venues/types';

function fakeAdapter(overrides: Partial<VenueAdapter> = {}): VenueAdapter {
  return {
    venue: 'binance',
    defaultIntervalHours: 8,
    marketUrl: ({ symbol }) => `https://example.test/${symbol}`,
    fetchCurrent: async () => ({ currentApr: 0.1, intervalHours: 8, nextFundingTime: Date.now() + HOUR_MS, markPrice: 100 }),
    fetchHistory: async (_m, _start, end) => ({
      points: Array.from({ length: 90 }, (_, i) => ({ time: end - i * 8 * HOUR_MS - 1000, rate: 0.0001 })),
      intervalHours: 8,
    }),
    ...overrides,
  };
}

beforeEach(() => clearMemoryCache());

describe('venueFunding', () => {
  it('combines current and history', async () => {
    const v = await venueFunding(fakeAdapter(), 'NVDA', { symbol: 'NVDAUSDT' });
    expect(v).toMatchObject({ venue: 'binance', asset: 'NVDA', symbol: 'NVDAUSDT', currentApr: 0.1, markPrice: 100, intervalHours: 8 });
    expect(v.apr7d).toBeCloseTo(0.1095, 6);
    expect(v.apr30d).toBeCloseTo(0.1095, 6);
    expect(v.error).toBeUndefined();
    expect(v.notes).toBeUndefined();
  });

  it('fails soft when the current-rate call fails', async () => {
    const v = await venueFunding(
      fakeAdapter({
        fetchCurrent: async () => {
          throw new Error('fapi.binance.com HTTP 429');
        },
      }),
      'NVDA',
      { symbol: 'NVDAUSDT' },
    );
    expect(v).toMatchObject({ error: 'fapi.binance.com HTTP 429', currentApr: null, markPrice: null, nextFundingTime: null, intervalHours: 8 });
    expect(v.apr30d).toBeCloseTo(0.1095, 6);
  });

  it('notes history failures but keeps the current rate', async () => {
    const v = await venueFunding(
      fakeAdapter({
        fetchHistory: async () => {
          throw new Error('timed out');
        },
      }),
      'MSTR',
      { symbol: 'MSTRUSDT' },
    );
    expect(v.currentApr).toBe(0.1);
    expect(v.apr7d).toBeNull();
    expect(v.notes).toEqual(['History unavailable: timed out']);
    expect(v.error).toBeUndefined();
  });

  it('does not cache failures', async () => {
    let calls = 0;
    const adapter = fakeAdapter({
      fetchCurrent: async () => {
        if (calls++ === 0) throw new Error('flaky');
        return { currentApr: 0.2, intervalHours: 8, nextFundingTime: null, markPrice: null };
      },
    });
    expect((await venueFunding(adapter, 'BTC', { symbol: 'BTCUSDT' })).error).toBe('flaky');
    expect((await venueFunding(adapter, 'BTC', { symbol: 'BTCUSDT' })).currentApr).toBe(0.2);
  });
});

describe('historyAprs', () => {
  it('flags short histories', async () => {
    const now = Date.now();
    const adapter = fakeAdapter({
      fetchHistory: async () => ({
        points: Array.from({ length: 30 }, (_, i) => ({ time: now - i * 8 * HOUR_MS, rate: 0.0001 })),
        intervalHours: 8,
      }),
    });
    const h = await historyAprs(adapter, { symbol: 'X' }, now);
    expect(h.notes?.[0]).toMatch(/^Only 10\.0 days of funding history$/);
    expect(h.apr30d).toBeCloseTo(0.1095, 3);
  });
});

describe('parseAssets', () => {
  it('defaults to BTC, NVDA, MSTR', () => {
    expect(parseAssets(null)).toEqual({ assets: ['BTC', 'NVDA', 'MSTR'], unknown: [] });
    expect(parseAssets(' ')).toEqual({ assets: ['BTC', 'NVDA', 'MSTR'], unknown: [] });
  });

  it('uppercases, dedupes and reports unknown assets', () => {
    expect(parseAssets('nvda, SPY,NVDA,doge')).toEqual({ assets: ['NVDA', 'SPY'], unknown: ['DOGE'] });
  });

  it("covers every Skate market's funding asset", () => {
    // cbBTC compares against BTC perps. syrupUSDG has no perp to compare with.
    expect(parseAssets('btc,nvda,mstr').unknown).toEqual([]);
    expect(SUPPORTED_ASSETS).toEqual(Object.keys(MARKETS));
  });
});

describe('cached', () => {
  const requestCtx = (): WaitUntil => ({ waitUntil: () => {} });

  it("never makes a request wait on another request's in-flight load", async () => {
    // Request A starts a load that never settles: in Workers, that is what happens when A is canceled mid-fetch.
    const a = requestCtx();
    void cached('bulk:test', 60, () => new Promise<number>(() => {}), { ctx: a });
    // Request B must load for itself instead of hanging on A's promise.
    let calls = 0;
    const b = requestCtx();
    const value = await cached('bulk:test', 60, async () => ++calls, { ctx: b });
    expect(value).toBe(1);
    expect(calls).toBe(1);
  });

  it('dedupes concurrent loads within one request', async () => {
    let calls = 0;
    const load = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return 'x';
    };
    const ctx = requestCtx();
    expect(await Promise.all([cached('k', 60, load, { ctx }), cached('k', 60, load, { ctx })])).toEqual(['x', 'x']);
    expect(calls).toBe(1);
  });

  it('shares settled values across requests until they expire', async () => {
    let calls = 0;
    const load = async () => ++calls;
    expect(await cached('k', 60, load, { ctx: requestCtx() })).toBe(1);
    expect(await cached('k', 60, load, { ctx: requestCtx() })).toBe(1);
    expect(await cached('fresh', 0, load, { ctx: requestCtx() })).toBe(2);
    expect(await cached('fresh', 0, load, { ctx: requestCtx() })).toBe(3);
  });

  it('does not keep failures', async () => {
    let calls = 0;
    const load = async () => {
      if (calls++ === 0) throw new Error('flaky');
      return 'ok';
    };
    await expect(cached('k', 60, load, { ctx: requestCtx() })).rejects.toThrow('flaky');
    expect(await cached('k', 60, load, { ctx: requestCtx() })).toBe('ok');
  });
});

describe('cached: stale-while-revalidate', () => {
  const ctxWith = () => {
    const tasks: Promise<unknown>[] = [];
    return { ctx: { waitUntil: (p: Promise<unknown>) => void tasks.push(p) }, settle: () => Promise.all(tasks) };
  };

  it('answers with the expired value at once and refreshes in the background', async () => {
    clearMemoryCache();
    let calls = 0;
    const load = async () => ++calls;
    const first = ctxWith();
    expect(await cached('swr', 0, load, { ctx: first.ctx, staleSeconds: 60 })).toBe(1);
    const second = ctxWith();
    expect(await cached('swr', 0, load, { ctx: second.ctx, staleSeconds: 60 })).toBe(1); // stale, served at once
    await second.settle();
    const third = ctxWith();
    expect(await cached('swr', 0, load, { ctx: third.ctx, staleSeconds: 60 })).toBe(2); // the refreshed value
  });

  it('keeps serving the stale value when the refresh fails', async () => {
    clearMemoryCache();
    let fail = false;
    const load = async () => {
      if (fail) throw new Error('down');
      return 'ok';
    };
    expect(await cached('swr-fail', 0, load, { ctx: ctxWith().ctx, staleSeconds: 60 })).toBe('ok');
    fail = true;
    const c = ctxWith();
    expect(await cached('swr-fail', 0, load, { ctx: c.ctx, staleSeconds: 60 })).toBe('ok');
    await c.settle();
    expect(await cached('swr-fail', 0, load, { ctx: ctxWith().ctx, staleSeconds: 60 })).toBe('ok');
  });

  it('loads normally past the stale window', async () => {
    clearMemoryCache();
    let calls = 0;
    const load = async () => ++calls;
    expect(await cached('swr-old', 0, load, { ctx: ctxWith().ctx })).toBe(1);
    expect(await cached('swr-old', 0, load, { ctx: ctxWith().ctx })).toBe(2); // no staleSeconds: blocking load
  });
});
