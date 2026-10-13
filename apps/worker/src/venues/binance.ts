import { cached, type WaitUntil } from '../cache';
import { fetchJson, num } from '../http';
import { annualize, inferIntervalHours, type FundingPoint } from '../funding/math';
import { MAX_PAGES, type CurrentFunding, type FundingHistory, type VenueAdapter } from './types';

const BASE = 'https://fapi.binance.com/fapi/v1';
const PAGE_SIZE = 1000;
const DEFAULT_INTERVAL = 8;

export interface BinancePremiumIndex {
  symbol: string;
  markPrice: string;
  /** Live estimate of the rate for the next settlement (decimal per settlement). */
  lastFundingRate: string;
  nextFundingTime: number;
}
export interface BinanceFundingInfo {
  symbol: string;
  fundingIntervalHours: number;
}
export interface BinanceFundingRow {
  symbol: string;
  fundingTime: number;
  fundingRate: string;
  rateType?: string;
}

export function normalizeBinanceCurrent(premium: BinancePremiumIndex, intervalHours: number): CurrentFunding {
  const rate = num(premium.lastFundingRate);
  return {
    currentApr: rate === null ? null : annualize(rate, intervalHours),
    intervalHours,
    nextFundingTime: num(premium.nextFundingTime),
    markPrice: num(premium.markPrice),
  };
}

/** Symbols absent from /fundingInfo use the default 8h interval. */
export function intervalFromInfo(info: readonly BinanceFundingInfo[], symbol: string): number {
  return info.find((x) => x.symbol === symbol)?.fundingIntervalHours ?? DEFAULT_INTERVAL;
}

/**
 * `rateType: "Special"` rows are one-off adjustments (e.g. corporate actions on TradFi perps), not market funding.
 * They're excluded from averages and surfaced as a note.
 */
export function normalizeBinanceHistory(rows: readonly BinanceFundingRow[]): FundingHistory {
  const points: FundingPoint[] = [];
  const special: BinanceFundingRow[] = [];
  for (const r of rows) {
    if (r.rateType && r.rateType !== 'Regular') {
      special.push(r);
      continue;
    }
    const rate = Number(r.fundingRate);
    if (Number.isFinite(rate)) points.push({ time: r.fundingTime, rate });
  }
  const notes = special.length
    ? [
        `Excluded ${special.length} special settlement${special.length > 1 ? 's' : ''}: ` +
          special
            .map((r) => `${(Number(r.fundingRate) * 100).toFixed(4)}% on ${new Date(r.fundingTime).toISOString().slice(0, 10)}`)
            .join(', '),
      ]
    : undefined;
  return { points, intervalHours: inferIntervalHours(points, DEFAULT_INTERVAL), ...(notes && { notes }) };
}

function loadIntervals(ctx?: WaitUntil): Promise<BinanceFundingInfo[]> {
  return cached(
    'bulk:binance:fundingInfo',
    3600,
    async () =>
      (await fetchJson<BinanceFundingInfo[]>(`${BASE}/fundingInfo`)).map(({ symbol, fundingIntervalHours }) => ({ symbol, fundingIntervalHours })),
    { edge: false, ctx },
  );
}

export const binance: VenueAdapter = {
  venue: 'binance',
  defaultIntervalHours: DEFAULT_INTERVAL,
  marketUrl: ({ symbol }) => `https://www.binance.com/en/futures/${symbol}`,

  async fetchCurrent({ symbol }, ctx) {
    const [premium, info] = await Promise.all([
      fetchJson<BinancePremiumIndex>(`${BASE}/premiumIndex?symbol=${symbol}`),
      loadIntervals(ctx).catch(() => []),
    ]);
    return normalizeBinanceCurrent(premium, intervalFromInfo(info, symbol));
  },

  async fetchHistory({ symbol }, startMs, endMs) {
    const rows: BinanceFundingRow[] = [];
    let cursor = startMs;
    for (let page = 0; page < MAX_PAGES && cursor <= endMs; page++) {
      const q = `symbol=${symbol}&startTime=${cursor}&endTime=${endMs}&limit=${PAGE_SIZE}`;
      const batch = await fetchJson<BinanceFundingRow[]>(`${BASE}/fundingRate?${q}`);
      rows.push(...batch);
      const last = batch.at(-1);
      if (batch.length < PAGE_SIZE || !last) break;
      cursor = last.fundingTime + 1; // ascending
    }
    return normalizeBinanceHistory(rows);
  },
};
