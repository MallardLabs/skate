import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { DAY_MS, windowApr } from '../src/funding/math';
import { normalizeArcusCurrent, normalizeArcusHistory, OFF_HOURS_NOTE, type ArcusFundingRates, type ArcusMarkets } from '../src/venues/arcus';
import {
  binance,
  INTERVAL_UNKNOWN_NOTE,
  intervalFromInfo,
  normalizeBinanceCurrent,
  normalizeBinanceHistory,
  type BinanceFundingInfo,
  type BinanceFundingRow,
  type BinancePremiumIndex,
} from '../src/venues/binance';
import {
  normalizeBitgetCurrent,
  normalizeBitgetHistory,
  unwrap,
  type BitgetCurrentRate,
  type BitgetEnvelope,
  type BitgetHistoryRow,
  type BitgetTicker,
} from '../src/venues/bitget';
import { dexOf, normalizeHyperliquidCurrent, normalizeHyperliquidHistory, type HlFundingRow, type HlMetaAndAssetCtxs } from '../src/venues/hyperliquid';
import {
  normalizeLighterCurrent,
  normalizeLighterHistory,
  type LighterFundingRates,
  type LighterFundings,
  type LighterOrderBookDetails,
} from '../src/venues/lighter';

import arcusFundingNvda from './fixtures/arcus-funding-NVDA.json';
import arcusMarkets from './fixtures/arcus-markets.json';
import binanceInfo from './fixtures/binance-funding-info.json';
import binanceHistoryNvda from './fixtures/binance-history-NVDA.json';
import binancePremiumNvda from './fixtures/binance-premium-NVDA.json';
import bitgetCurrentNvda from './fixtures/bitget-current-NVDA.json';
import bitgetHistoryNvda from './fixtures/bitget-history-NVDA.json';
import bitgetTickerNvda from './fixtures/bitget-ticker-NVDA.json';
import hlHistoryNvda from './fixtures/hl-history-xyz-NVDA.json';
import hlMetaMain from './fixtures/hl-meta-main.json';
import hlMetaXyz from './fixtures/hl-meta-xyz.json';
import lighterFundings122 from './fixtures/lighter-fundings-122.json';
import lighterOrderbook110 from './fixtures/lighter-orderbook-110.json';
import lighterRates from './fixtures/lighter-funding-rates.json';

const NOW = Date.UTC(2026, 9, 5, 6, 30);

/** Independent reference: sum of rates in (now − days, now] × 365 / days. */
function refApr(points: { time: number; rate: number }[], now: number, days: number): number {
  const sum = points.filter((p) => p.time > now - days * DAY_MS && p.time <= now).reduce((s, p) => s + p.rate, 0);
  return (sum * 365) / days;
}

describe('hyperliquid', () => {
  it('splits HIP-3 dex prefixes', () => {
    expect(dexOf('xyz:NVDA')).toBe('xyz');
    expect(dexOf('BTC')).toBe('');
  });

  it('annualizes the hourly predicted rate (× 8760)', () => {
    const nvda = normalizeHyperliquidCurrent(hlMetaXyz as unknown as HlMetaAndAssetCtxs, 'xyz:NVDA', NOW);
    expect(nvda.currentApr).toBeCloseTo(0.00000625 * 8760, 12); // xyz floor ≈ 5.475%
    expect(nvda.markPrice).toBe(235.23);
    expect(nvda.intervalHours).toBe(1);
    expect(nvda.nextFundingTime).toBe(Date.UTC(2026, 9, 5, 7));

    const btc = normalizeHyperliquidCurrent(hlMetaMain as unknown as HlMetaAndAssetCtxs, 'BTC', NOW);
    expect(btc.currentApr).toBeCloseTo(0.1095, 10);
    expect(btc.markPrice).toBe(85856);
  });

  it('throws when the coin is not on the dex', () => {
    expect(() => normalizeHyperliquidCurrent(hlMetaXyz as unknown as HlMetaAndAssetCtxs, 'xyz:AAPL', NOW)).toThrow(/not listed/);
  });

  it('normalizes history rows (decimal per hour, ms timestamps)', () => {
    const rows = hlHistoryNvda as HlFundingRow[];
    const pts = normalizeHyperliquidHistory(rows);
    expect(pts).toHaveLength(rows.length);
    expect(pts[0]).toEqual({ time: rows[0]!.time, rate: Number(rows[0]!.fundingRate) });
    const now = rows.at(-1)!.time + 60_000;
    const r = windowApr(pts, now, 7, 1);
    expect(r.apr).toBeCloseTo(refApr(pts, now, 7), 12);
    // Hourly series: sum × 365/7 equals mean × 8760 over the 168 rows in the window.
    const last168 = pts.slice(-168);
    expect(r.apr).toBeCloseTo((last168.reduce((s, p) => s + p.rate, 0) / 168) * 8760, 6);
  });
});

describe('lighter', () => {
  const rates = lighterRates as LighterFundingRates;

  it('uses the lighter-exchange row and annualizes the 8h-equivalent rate (× 3 × 365)', () => {
    const cur = normalizeLighterCurrent(rates, lighterOrderbook110 as LighterOrderBookDetails, 110, NOW);
    expect(cur.currentApr).toBeCloseTo(0.000032 * 3 * 365, 12); // not binance's 0.00006609 for the same market id
    expect(cur.markPrice).toBe(235.432);
    expect(cur.intervalHours).toBe(1);
    expect(cur.nextFundingTime).toBe(Date.UTC(2026, 9, 5, 7));
  });

  it('tolerates a missing mark price and rejects unknown markets', () => {
    expect(normalizeLighterCurrent(rates, null, 122, NOW).markPrice).toBeNull();
    expect(() => normalizeLighterCurrent(rates, null, 999, NOW)).toThrow(/not listed/);
  });

  it('converts percent to decimal and signs by direction', () => {
    const pts = normalizeLighterHistory([
      { timestamp: 1790481600, rate: '0.0006', direction: 'short' },
      { timestamp: 1790485200, rate: '0.0004', direction: 'long' },
    ]);
    expect(pts[0]!.time).toBe(1790481600000);
    expect(pts[0]!.rate).toBeCloseTo(-0.000006, 15);
    expect(pts[1]!.rate).toBeCloseTo(0.000004, 15);
  });

  it('averages fixture history with shorts netted out', () => {
    const rows = (lighterFundings122 as LighterFundings).fundings;
    const pts = normalizeLighterHistory(rows);
    expect(pts.filter((p) => p.rate < 0).length).toBe(rows.filter((r) => r.direction === 'short' && Number(r.rate) > 0).length);
    const now = rows.at(-1)!.timestamp * 1000 + 60_000;
    expect(windowApr(pts, now, 7, 1).apr).toBeCloseTo(refApr(pts, now, 7), 12);
    // Base interest alone (0.0004%/h) is ≈3.5% APR; the netted figure must stay well below the unsigned one.
    const unsigned = refApr(pts.map((p) => ({ ...p, rate: Math.abs(p.rate) })), now, 7);
    expect(windowApr(pts, now, 7, 1).apr!).toBeLessThan(unsigned);
  });
});

describe('arcus', () => {
  const markets = arcusMarkets as ArcusMarkets;

  it('annualizes the predicted hourly rate and converts nextFundingAt seconds → ms', () => {
    const nvda = normalizeArcusCurrent(markets, 'NVDA-USD');
    expect(nvda.currentApr).toBeCloseTo(0.00000474537037037 * 8760, 12);
    expect(nvda.nextFundingTime).toBe(1791183600 * 1000);
    expect(nvda.markPrice).toBe(235.25);
    expect(nvda.notes).toEqual([OFF_HOURS_NOTE]);

    const btc = normalizeArcusCurrent(markets, 'BTC-USD');
    expect(btc.currentApr).toBeCloseTo(0.1095, 10);
    expect(btc.notes).toBeUndefined();
  });

  it('falls back to the applied fundingRate when no prediction is given', () => {
    const m = { markets: [{ marketDisplayName: 'X-USD', fundingRate: '0.00001', nextFundingRate: null }] };
    expect(normalizeArcusCurrent(m, 'X-USD').currentApr).toBeCloseTo(0.0876, 12);
    expect(() => normalizeArcusCurrent(m, 'Y-USD')).toThrow(/not listed/);
  });

  it('converts µs history timestamps to ms', () => {
    const rows = (arcusFundingNvda as ArcusFundingRates).fundingRates;
    const pts = normalizeArcusHistory(rows);
    expect(pts[0]).toEqual({ time: 1791180000000, rate: Number(rows[0]!.fundingRate) });
    const now = pts[0]!.time + 60_000;
    expect(windowApr(pts, now, 7, 1).apr).toBeCloseTo(refApr(pts, now, 7), 12);
  });
});

describe('binance', () => {
  it('annualizes lastFundingRate by the symbol interval', () => {
    const premium = binancePremiumNvda as BinancePremiumIndex;
    const info = binanceInfo as BinanceFundingInfo[];
    const cur = normalizeBinanceCurrent(premium, intervalFromInfo(info, 'NVDAUSDT'));
    expect(cur.intervalHours).toBe(8);
    expect(cur.currentApr).toBeCloseTo(0.00006382 * 3 * 365, 12);
    expect(cur.nextFundingTime).toBe(1791187200000);
    expect(cur.markPrice).toBeCloseTo(235.59563428, 8);
    expect(normalizeBinanceCurrent(premium, 4).currentApr).toBeCloseTo(0.00006382 * 6 * 365, 12);
  });

  it('defaults to 8h for symbols missing from fundingInfo', () => {
    expect(intervalFromInfo([], 'NVDAUSDT')).toBe(8);
    expect(intervalFromInfo([{ symbol: 'XUSDT', fundingIntervalHours: 4 }], 'XUSDT')).toBe(4);
  });

  it('excludes Special settlements and notes them', () => {
    const rows = binanceHistoryNvda as BinanceFundingRow[];
    const special = rows.filter((r) => r.rateType === 'Special');
    expect(special).toHaveLength(1);
    const h = normalizeBinanceHistory(rows);
    expect(h.points).toHaveLength(rows.length - 1);
    expect(h.points.some((p) => p.rate === Number(special[0]!.fundingRate))).toBe(false);
    expect(h.intervalHours).toBe(8);
    expect(h.notes).toEqual([`Excluded 1 special settlement: -0.1117% on ${new Date(special[0]!.fundingTime).toISOString().slice(0, 10)}`]);
    const now = rows.at(-1)!.fundingTime + 60_000;
    expect(windowApr(h.points, now, 30, 8).apr).toBeCloseTo(refApr(h.points, now, 30), 12);
  });
});

describe('bitget', () => {
  it('annualizes by fundingRateInterval and takes mark price from the ticker', () => {
    const cur = normalizeBitgetCurrent(
      bitgetCurrentNvda as BitgetEnvelope<BitgetCurrentRate[]>,
      bitgetTickerNvda as BitgetEnvelope<BitgetTicker[]>,
    );
    expect(cur.currentApr).toBe(0); // fixture captured off-hours
    expect(cur.intervalHours).toBe(8);
    expect(cur.nextFundingTime).toBe(1791187200000);
    expect(cur.markPrice).toBe(Number((bitgetTickerNvda as BitgetEnvelope<BitgetTicker[]>).data[0]!.markPrice));

    const synthetic = normalizeBitgetCurrent(
      { code: '00000', msg: 'success', data: [{ symbol: 'X', fundingRate: '0.0001', fundingRateInterval: '4', nextUpdate: '1' }] },
      null,
    );
    expect(synthetic.currentApr).toBeCloseTo(0.0001 * 6 * 365, 12);
    expect(synthetic.markPrice).toBeNull();
  });

  it('throws on error envelopes (non-00000 code)', () => {
    expect(() => unwrap({ code: '40034', msg: 'Parameter does not exist', data: null })).toThrow(/40034/);
  });

  it('normalizes newest-first history pages', () => {
    const rows = (bitgetHistoryNvda as BitgetEnvelope<BitgetHistoryRow[]>).data;
    const pts = normalizeBitgetHistory(rows);
    expect(pts).toHaveLength(100);
    expect(pts[0]).toEqual({ time: 1791158400000, rate: 0 });
    const now = pts[0]!.time + 60_000;
    expect(windowApr(pts, now, 30, 8).apr).toBeCloseTo(refApr(pts, now, 30), 12);
  });
});

describe('binance without /fundingInfo (2026-10-29 D-05)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearMemoryCache();
  });

  it("gives no current APR when the symbol's interval can't be read, rather than the 8h default's", async () => {
    clearMemoryCache();
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/premiumIndex')) return Response.json(binancePremiumNvda);
      return new Response('busy', { status: 503 });
    });
    const cur = await binance.fetchCurrent({ symbol: 'NVDAUSDT' });
    expect(cur.currentApr).toBeNull();
    expect(cur.notes).toEqual([INTERVAL_UNKNOWN_NOTE]);
    expect(cur.markPrice).toBeCloseTo(235.59563428, 6);
  });
});

describe('intervals a venue reports (2026-10-29 D-23)', () => {
  it("falls back to the default for one that isn't whole hours from 1 to 24", () => {
    const rate = { code: '00000', msg: 'success', data: [{ symbol: 'NVDAUSDT', fundingRate: '0.0001', fundingRateInterval: '0' }] } as BitgetEnvelope<BitgetCurrentRate[]>;
    const cur = normalizeBitgetCurrent(rate, null);
    expect(cur.intervalHours).toBe(8);
    expect(cur.currentApr).toBeCloseTo(0.0001 * 3 * 365, 12);
    expect(intervalFromInfo([{ symbol: 'NVDAUSDT', fundingIntervalHours: -4 }], 'NVDAUSDT')).toBe(8);
  });
});

describe("the units the recorded answers pin (2026-10-29 D-24; the rest isn't verified without the network)", () => {
  it('Arcus: history in microseconds and nextFundingAt in seconds, an hour apart, at one rate basis', () => {
    const rows = (arcusFundingNvda as ArcusFundingRates).fundingRates;
    const nvda = (arcusMarkets as ArcusMarkets).markets.find((m) => m.marketDisplayName === 'NVDA-USD')!;
    const newest = rows.reduce((a, b) => (b.time > a.time ? b : a));
    // Settlements an hour apart, and the next one an hour after the newest: only if `time` is µs and nextFundingAt s.
    const times = rows.map((r) => r.time).sort((a, b) => b - a);
    expect(new Set(times.slice(1).map((t, i) => times[i]! - t))).toEqual(new Set([3_600_000_000]));
    expect(nvda.nextFundingAt! * 1_000 - Math.floor(newest.time / 1_000)).toBe(3_600_000);
    // The rate just applied is the newest settled one: current and history share a basis.
    expect(nvda.fundingRate).toBe(newest.fundingRate);
    // The base rates /markets lists (NVDA's and MSTR's off hours, BTC's floor) times 24 x 360 are whole bps a year
    // (4.37%, 4.10%, 10.80%): an annual rate paid hourly, on a 360-day year. Annualized x 8760, they read 365/360 high.
    for (const m of (arcusMarkets as ArcusMarkets).markets) {
      for (const r of [m.fundingRate!, m.nextFundingRate!]) {
        const bps = Number(r) * 8_640 * 10_000;
        expect(Math.abs(bps - Math.round(bps))).toBeLessThan(1e-6);
      }
    }
  });

  it("Lighter: history hourly in seconds, its `rate` a percent of the mark (`value` is rate% x price)", () => {
    const rows = (lighterFundings122 as LighterFundings).fundings as (LighterFundings['fundings'][number] & { value: string })[];
    expect(new Set(rows.slice(1).map((r, i) => r.timestamp - rows[i]!.timestamp))).toEqual(new Set([3_600]));
    // value / (rate / 100) is one price for every row (MSTR's, about $153 to $166 over the month): `rate` is a percent.
    const prices = rows.filter((r) => Number(r.rate) > 0).map((r) => Number(r.value) / (Number(r.rate) / 100));
    expect(Math.max(...prices) / Math.min(...prices)).toBeLessThan(1.1);
    expect(Math.min(...prices)).toBeGreaterThan(100);
  });
});
