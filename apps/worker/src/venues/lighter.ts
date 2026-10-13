import { cached } from '../cache';
import { fetchJson, num, UpstreamError } from '../http';
import { HOUR_MS, nextHour, type FundingPoint } from '../funding/math';
import { MAX_PAGES, type CurrentFunding, type VenueAdapter } from './types';

const BASE = 'https://mainnet.zklighter.elliot.ai/api/v1';

export interface LighterFundingRates {
  funding_rates: { market_id: number; exchange: string; symbol: string; rate: number }[];
}
export interface LighterOrderBookDetails {
  order_book_details: { market_id: number; mark_price?: string | null; last_trade_price?: number | null }[];
}
export interface LighterFundingRow {
  timestamp: number;
  rate: string;
  direction: 'long' | 'short' | string;
}
export interface LighterFundings {
  fundings: LighterFundingRow[];
}

export function normalizeLighterCurrent(
  rates: LighterFundingRates,
  details: LighterOrderBookDetails | null,
  marketId: number,
  nowMs: number,
): CurrentFunding {
  // /funding-rates mixes several exchanges' rates for Lighter's markets; only exchange === 'lighter' is Lighter's own.
  const row = rates.funding_rates.find((r) => r.exchange === 'lighter' && r.market_id === marketId);
  if (!row) throw new UpstreamError(`lighter: market ${marketId} not listed`);
  const d = details?.order_book_details.find((x) => x.market_id === marketId);
  return {
    // `rate` is an 8h-equivalent decimal even though Lighter settles hourly: × 3 × 365 to annualize.
    currentApr: row.rate * 3 * 365,
    intervalHours: 1,
    nextFundingTime: nextHour(nowMs),
    markPrice: num(d?.mark_price) ?? num(d?.last_trade_price),
  };
}

export function normalizeLighterHistory(rows: readonly LighterFundingRow[]): FundingPoint[] {
  return rows
    .map((r) => ({
      time: r.timestamp * 1000, // seconds → ms
      // History `rate` is an unsigned PERCENT per hour; `direction: 'short'` means shorts paid longs.
      rate: ((r.direction === 'short' ? -1 : 1) * Number(r.rate)) / 100,
    }))
    .filter((p) => Number.isFinite(p.rate));
}

function marketId(id: number | undefined): number {
  if (id === undefined) throw new Error('lighter market id missing');
  return id;
}

export const lighter: VenueAdapter = {
  venue: 'lighter',
  defaultIntervalHours: 1,
  marketUrl: ({ symbol }) => `https://app.lighter.xyz/trade/${symbol}`,

  async fetchCurrent({ id }, ctx) {
    const mid = marketId(id);
    const [rates, details] = await Promise.all([
      cached('bulk:lighter:funding-rates', 60, () => fetchJson<LighterFundingRates>(`${BASE}/funding-rates`), { edge: false, ctx }),
      // Mark price is a nice-to-have; don't fail the venue over it.
      fetchJson<LighterOrderBookDetails>(`${BASE}/orderBookDetails?market_id=${mid}`).catch(() => null),
    ]);
    return normalizeLighterCurrent(rates, details, mid, Date.now());
  },

  async fetchHistory({ id }, startMs, endMs) {
    const mid = marketId(id);
    const endSec = Math.floor(endMs / 1000);
    const rows: LighterFundingRow[] = [];
    let cursor = Math.floor(startMs / 1000);
    // With start_timestamp set, the API returns the whole range ascending (count_back is ignored). Page forward
    // only if a response stops well short of the end.
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = `market_id=${mid}&resolution=1h&start_timestamp=${cursor}&end_timestamp=${endSec}&count_back=1000`;
      const batch = (await fetchJson<LighterFundings>(`${BASE}/fundings?${q}`)).fundings ?? [];
      rows.push(...batch);
      const last = batch.at(-1);
      if (!last || last.timestamp * 1000 >= endMs - 2 * HOUR_MS) break;
      cursor = last.timestamp + 1;
    }
    return { points: normalizeLighterHistory(rows), intervalHours: 1 };
  },
};
