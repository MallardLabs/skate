import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { DEFAULT_SUSDE_APY } from '../src/keeper/config';
import { accruedFeedApy, ETHENA_YIELD_URL, susdeYield } from '../src/yields';

const ethena = (body: unknown, status = 200) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      expect(url).toBe(ETHENA_YIELD_URL);
      return new Response(JSON.stringify(body), { status });
    }),
  );

describe("sUSDe's yield, from Ethena's own figures", () => {
  beforeEach(() => {
    clearMemoryCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports the 30-day average as a decimal APY, and the keeper accrues the feed at the same figure', async () => {
    ethena({ avg30dSusdeYield: { lastUpdated: '2 Dec 26', value: 4.883571428571429 }, stakingYield: { value: 4.75 } });
    const y = await susdeYield({});
    expect(y.source).toBe('issuer-api');
    expect(y.apy).toBeCloseTo(0.04883571, 8);
    expect(await accruedFeedApy({}, 'SUSDE')).toBe(y.apy);
  });

  it.each([
    ['an error status', { avg30dSusdeYield: { value: 4.9 } }, 503],
    ['no 30-day figure', { stakingYield: { value: 4.75 } }, 200],
    ['a figure that is no number', { avg30dSusdeYield: { value: '4.9' } }, 200],
    ['a figure at or past 100% a year', { avg30dSusdeYield: { value: 140 } }, 200],
    ['a negative figure', { avg30dSusdeYield: { value: -2 } }, 200],
  ])('falls back to SUSDE_APY on %s', async (_what, body, status) => {
    ethena(body, status);
    expect(await susdeYield({})).toMatchObject({ apy: DEFAULT_SUSDE_APY, source: 'fallback' });
    clearMemoryCache();
    expect(await susdeYield({ SUSDE_APY: '0.061' })).toMatchObject({ apy: 0.061, source: 'fallback' });
  });

  it('has no rate for a feed the keeper copies from mainnet', async () => {
    expect(await accruedFeedApy({}, 'NVDA')).toBeNull();
  });
});
