import { beforeEach, describe, expect, it } from 'vitest';
import { parseAssets } from '../src/assets';
import { clearMemoryCache } from '../src/cache';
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
});
