import { getDeployment, marketKey, type MarketSnapshot, type SkateMarket } from '@skate/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import type { MarketRatesResponse } from '../src/types';

// The reads are the SDK's own (covered there), so they're mocked: these tests cover what the endpoint makes of them.
const reads = vi.hoisted(() => ({ fail: new Set<string>(), calls: 0 }));
vi.mock('@skate/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@skate/sdk')>()),
  readMarketSnapshot: async (_client: unknown, _d: unknown, market: SkateMarket) => {
    reads.calls++;
    if (reads.fail.has(market.symbol)) throw new Error(`${market.symbol}: RPC Request failed`);
    return snapshot(market);
  },
}));

const { getMarketRates, MARKETS_FAIL_S, MARKETS_LAST_GOOD_S } = await import('../src/markets');
const { default: worker } = await import('../src/index');

// By key: markets on one collateral (NVDA, NVDA-galaxy, NVDA-thesis) are each their own entry.
const KEYS = getDeployment(46630).markets.map(marketKey);
// About 5.5%/yr, per second and scaled 1e18 (NVDA on testnet, 2026-10-20). A bigint on chain, so it travels as a string.
const RATE = 1_697_458_634n;

function snapshot(market: SkateMarket): MarketSnapshot {
  return {
    market,
    borrowRatePerSecond: RATE,
    borrowApy: 0.055,
    tradeFeeBps: 10,
    swapFeeBps: market.vault ? 0 : 5,
  } as MarketSnapshot;
}

const ENV = { TESTNET_RPC_URL: 'https://testnet.example' };
const ctx = () => ({ waitUntil: () => {}, passThroughOnException: () => {} }) as unknown as ExecutionContext;

describe('GET /v1/markets', () => {
  beforeEach(() => {
    clearMemoryCache();
    reads.fail.clear();
    reads.calls = 0;
  });
  afterEach(() => vi.restoreAllMocks());

  it("reports every testnet market's rate and fees, keyed by market key, with the rate as a string", async () => {
    const r = await getMarketRates(ENV, ctx());
    expect(r.chainId).toBe(46630);
    expect(Object.keys(r.markets).sort()).toEqual([...KEYS].sort());
    expect(r.markets.NVDA).toEqual({ borrowRatePerSecond: '1697458634', borrowApy: 0.055, tradeFeeBps: 10, swapFeeBps: 5 });
    expect(r.markets.spUSDG!.swapFeeBps).toBe(0);
    // Cached: a second request doesn't read again.
    await getMarketRates(ENV, ctx());
    expect(reads.calls).toBe(KEYS.length);
  });

  it('leaves out a market whose read failed, and logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.fail.add('MSTR');
    const r = await getMarketRates(ENV, ctx());
    expect(r.markets.MSTR).toBeUndefined();
    expect(Object.keys(r.markets)).toHaveLength(KEYS.length - 1);
    expect(warn).toHaveBeenCalledWith('[markets] MSTR: read failed:', 'MSTR: RPC Request failed');
  });

  it('serves the last rates kept when no market can be read, until they are too old', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = new Map<string, string>();
    const KEEPER = { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k) };
    const env = { ...ENV, KEEPER } as unknown as typeof ENV;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const first = await getMarketRates(env);
    expect(kv.size).toBe(1);

    // Every read fails (the RPC refuses this location): the rates kept a minute ago are served, not an error.
    for (const m of getDeployment(46630).markets) reads.fail.add(m.symbol);
    clearMemoryCache();
    clock.mockReturnValue(now + 60_000);
    expect(await getMarketRates(env)).toEqual(first);

    // Past MARKETS_LAST_GOOD_S they are no longer worth showing.
    clearMemoryCache();
    clock.mockReturnValue(now + (MARKETS_LAST_GOOD_S + 1) * 1000);
    await expect(getMarketRates(env)).rejects.toThrow('no testnet market could be read');
  });

  it('throws when no market could be read, and remembers that for a few seconds only', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const m of getDeployment(46630).markets) reads.fail.add(m.symbol);
    await expect(getMarketRates(ENV, ctx())).rejects.toThrow('no testnet market could be read');
    expect(reads.calls).toBe(KEYS.length);

    // A burst of requests during an RPC outage reads nothing more.
    reads.fail.clear();
    await expect(getMarketRates(ENV, ctx())).rejects.toThrow('no testnet market could be read');
    expect(reads.calls).toBe(KEYS.length);

    clock.mockReturnValue(now + MARKETS_FAIL_S * 1000);
    expect(Object.keys((await getMarketRates(ENV, ctx())).markets)).toHaveLength(KEYS.length);
    expect(MARKETS_FAIL_S).toBe(15);
  });

  it('is served by the worker with a cache header', async () => {
    const res = await worker.fetch!(new Request('https://w.example/v1/markets') as never, ENV, ctx());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=15');
    const body = (await res.json()) as MarketRatesResponse;
    expect(body.markets.cbBTC!.borrowRatePerSecond).toBe('1697458634');
  });

  it('answers 500 when every read fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const m of getDeployment(46630).markets) reads.fail.add(m.symbol);
    const res = await worker.fetch!(new Request('https://w.example/v1/markets') as never, ENV, ctx());
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
