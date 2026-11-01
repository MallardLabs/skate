import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARKETS, parseAssets, SUPPORTED_ASSETS } from '../src/assets';
import { cached, clearMemoryCache, type WaitUntil } from '../src/cache';
import { CURRENT_FAIL_S, getFunding, HISTORY_FAIL_S, historyAprs, venueFunding } from '../src/funding';
import { HOUR_MS } from '../src/funding/math';
import { binance, INTERVAL_UNKNOWN_NOTE } from '../src/venues/binance';
import type { VenueAdapter } from '../src/venues/types';
import binancePremiumNvda from './fixtures/binance-premium-NVDA.json';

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
afterEach(() => vi.restoreAllMocks());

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

  it('remembers a failure for a minute (history for ten), keeping the error, then tries again', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let current = 0;
    let history = 0;
    const adapter = fakeAdapter({
      fetchCurrent: async () => {
        if (current++ === 0) throw new Error('flaky');
        return { currentApr: 0.2, intervalHours: 8, nextFundingTime: null, markPrice: null };
      },
      fetchHistory: async () => {
        history++;
        throw new Error('history down');
      },
    });
    expect((await venueFunding(adapter, 'BTC', { symbol: 'BTCUSDT' })).error).toBe('flaky');
    // Within the minute: the same error (the web's browser fallback keys on it), and no new upstream call.
    const again = await venueFunding(adapter, 'BTC', { symbol: 'BTCUSDT' });
    expect(again.error).toBe('flaky');
    expect(again.notes).toEqual(['History unavailable: history down']);
    expect([current, history]).toEqual([1, 1]);

    clock.mockReturnValue(now + CURRENT_FAIL_S * 1000);
    expect((await venueFunding(adapter, 'BTC', { symbol: 'BTCUSDT' })).currentApr).toBe(0.2);
    expect(history).toBe(1);
    clock.mockReturnValue(now + HISTORY_FAIL_S * 1000);
    await venueFunding(adapter, 'BTC', { symbol: 'BTCUSDT' });
    expect(history).toBe(2);
    expect([CURRENT_FAIL_S, HISTORY_FAIL_S]).toEqual([60, 600]);
  });
});

describe('getFunding', () => {
  it('asks a venue that refuses the worker once per minute, not on every request', async () => {
    // Binance and Bitget answer Workers with 403 or a WAF block (see client.ts); the others are down too here.
    const hosts: Record<string, number> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const host = new URL(String(input)).host;
      hosts[host] = (hosts[host] ?? 0) + 1;
      if (host.includes('binance') || host.includes('bitget')) return new Response('blocked', { status: 403 });
      return new Response('{}', { status: 500 });
    });
    const ctx = () => ({ waitUntil: () => {} });
    const first = await getFunding(SUPPORTED_ASSETS, ctx());
    const after1 = { ...hosts };
    await getFunding(SUPPORTED_ASSETS, ctx());
    await getFunding(SUPPORTED_ASSETS, ctx());
    expect(hosts).toEqual(after1);
    // The blocked venues still report an error, so the web fetches them from the browser.
    expect(first.assets.NVDA!.find((r) => r.venue === 'binance')!.error).toBe('fapi.binance.com HTTP 403');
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
    // Base: Coinbase's stock tokens (SPCXc is SpaceX) and deSPXA, an S&P 500 fund.
    expect(parseAssets('nvda,aapl,amzn,meta,tsla,msft,spcx,sp500').unknown).toEqual([]);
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

  it('does not keep failures unless asked to', async () => {
    let calls = 0;
    const load = async () => {
      if (calls++ === 0) throw new Error('flaky');
      return 'ok';
    };
    await expect(cached('k', 60, load, { ctx: requestCtx() })).rejects.toThrow('flaky');
    expect(await cached('k', 60, load, { ctx: requestCtx() })).toBe('ok');
  });

  it('remembers a failure for failSeconds and rethrows it without loading', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let calls = 0;
    const load = async () => {
      calls++;
      if (calls === 1) throw new Error('down');
      return 'ok';
    };
    const opts = { ctx: requestCtx(), failSeconds: 15 };
    await expect(cached('neg', 60, load, opts)).rejects.toThrow('down');
    await expect(cached('neg', 60, load, { ...opts, ctx: requestCtx() })).rejects.toThrow('down');
    expect(calls).toBe(1);
    clock.mockReturnValue(now + 15_000);
    expect(await cached('neg', 60, load, { ...opts, ctx: requestCtx() })).toBe('ok');
    expect(calls).toBe(2);
    clock.mockRestore();
  });

  it('serves a stale value over a remembered failure, and refreshes it at most once per failSeconds', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let calls = 0;
    let fail = false;
    const load = async () => {
      calls++;
      if (fail) throw new Error('down');
      return calls;
    };
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void tasks.push(p) };
    const opts = { ctx, staleSeconds: 600, failSeconds: 60 };
    expect(await cached('neg-swr', 10, load, opts)).toBe(1);
    fail = true;
    clock.mockReturnValue(now + 20_000);
    expect(await cached('neg-swr', 10, load, opts)).toBe(1); // stale; a refresh starts and fails
    await Promise.all(tasks);
    expect(await cached('neg-swr', 10, load, opts)).toBe(1);
    await Promise.all(tasks);
    expect(calls).toBe(2); // the failed refresh isn't retried within the minute
    clock.mockRestore();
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

describe("a row whose current call failed (2026-10-29 D-22)", () => {
  it('shows the interval its history settles at, not the venue default', async () => {
    const v = await venueFunding(
      fakeAdapter({
        fetchCurrent: async () => {
          throw new Error('busy');
        },
        fetchHistory: async (_m, _start, end) => ({
          points: Array.from({ length: 90 }, (_, i) => ({ time: end - i * 4 * HOUR_MS - 1000, rate: 0.0001 })),
          intervalHours: 4,
        }),
      }),
      'NVDA',
      { symbol: 'NVDAUSDT' },
    );
    expect(v.currentApr).toBeNull();
    expect(v.intervalHours).toBe(4);
  });
});

describe("a binance row whose /fundingInfo failed (2026-10-29 D-05 residual)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows and steps by the interval its history settles at, not the 8h default', async () => {
    const nft = binancePremiumNvda.nextFundingTime;
    const now = nft + HOUR_MS; // the cached nextFundingTime has passed, so it's rolled forward
    vi.spyOn(Date, 'now').mockReturnValue(now);
    // A 4h symbol: settlements every 4h over the last 30 days.
    const rows = Array.from({ length: 180 }, (_, i) => ({
      symbol: 'NVDAUSDT',
      fundingTime: nft - (179 - i) * 4 * HOUR_MS,
      fundingRate: '0.0001',
      rateType: 'Regular',
    }));
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/premiumIndex')) return Response.json(binancePremiumNvda);
      if (url.includes('/fundingRate')) return Response.json(rows);
      return new Response('busy', { status: 503 }); // /fundingInfo
    });
    const v = await venueFunding(binance, 'NVDA', { symbol: 'NVDAUSDT' });
    expect(v.currentApr).toBeNull();
    expect(v.notes).toContain(INTERVAL_UNKNOWN_NOTE);
    expect(v.intervalHours).toBe(4);
    expect(v.nextFundingTime).toBe(nft + 4 * HOUR_MS);
  });
});
