import { cached } from '../cache';
import { fetchJson, num, UpstreamError } from '../http';
import { annualize, type FundingPoint } from '../funding/math';
import { MAX_PAGES, type CurrentFunding, type VenueAdapter } from './types';

const BASE = 'https://api.arcus.xyz/v1';
const PAGE_SIZE = 1000;

export interface ArcusMarket {
  marketDisplayName: string;
  fundingRate?: string | null;
  nextFundingRate?: string | null;
  /** Unix SECONDS (unlike the µs history timestamps). */
  nextFundingAt?: number | null;
  markPrice?: string | null;
  isOutsideRth?: boolean;
  category?: string;
}
export interface ArcusMarkets {
  markets: ArcusMarket[];
}
export interface ArcusFundingRow {
  fundingRate: string;
  /** Unix MICROseconds. */
  time: number;
}
export interface ArcusFundingRates {
  fundingRates: ArcusFundingRow[];
}

export const OFF_HOURS_NOTE = 'Off-hours: funding locked to base rate';

export function normalizeArcusCurrent(raw: ArcusMarkets, symbol: string): CurrentFunding {
  const m = raw.markets.find((x) => x.marketDisplayName === symbol);
  if (!m) throw new UpstreamError(`arcus: ${symbol} not listed`);
  // Hourly decimal. `nextFundingRate` is the live estimate for the upcoming settlement (what a position opened now
  // pays); `fundingRate` is the one just applied.
  const rate = num(m.nextFundingRate) ?? num(m.fundingRate);
  const notes = m.isOutsideRth ? [OFF_HOURS_NOTE] : undefined;
  return {
    currentApr: rate === null ? null : annualize(rate, 1),
    intervalHours: 1,
    nextFundingTime: m.nextFundingAt ? m.nextFundingAt * 1000 : null,
    markPrice: num(m.markPrice),
    ...(notes && { notes }),
  };
}

export function normalizeArcusHistory(rows: readonly ArcusFundingRow[]): FundingPoint[] {
  return rows
    .map((r) => ({ time: Math.floor(r.time / 1000), rate: Number(r.fundingRate) })) // µs → ms
    .filter((p) => Number.isFinite(p.rate));
}

export const arcus: VenueAdapter = {
  venue: 'arcus',
  defaultIntervalHours: 1,
  marketUrl: ({ symbol }) => `https://app.arcus.xyz/trade/${symbol}`,

  async fetchCurrent({ symbol }, ctx) {
    const raw = await cached('bulk:arcus:markets', 60, () => fetchJson<ArcusMarkets>(`${BASE}/markets`), { edge: false, ctx });
    return normalizeArcusCurrent(raw, symbol);
  },

  async fetchHistory({ symbol }, startMs, endMs) {
    const rows: ArcusFundingRow[] = [];
    const fromUs = startMs * 1000;
    let toUs = endMs * 1000;
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = `market=${encodeURIComponent(symbol)}&from=${fromUs}&to=${toUs}&limit=${PAGE_SIZE}`;
      const batch = (await fetchJson<ArcusFundingRates>(`${BASE}/fundingRates?${q}`)).fundingRates ?? [];
      rows.push(...batch);
      const oldest = batch.at(-1);
      if (batch.length < PAGE_SIZE || !oldest) break;
      toUs = oldest.time - 1; // newest-first; continue just before the oldest row
    }
    return { points: normalizeArcusHistory(rows), intervalHours: 1 };
  },
};
