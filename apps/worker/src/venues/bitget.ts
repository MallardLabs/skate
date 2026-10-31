import { fetchJson, num, UpstreamError } from '../http';
import { annualize, inferIntervalHours, validIntervalHours, type FundingPoint } from '../funding/math';
import { MAX_PAGES, type CurrentFunding, type VenueAdapter } from './types';

const BASE = 'https://api.bitget.com/api/v2/mix/market';
const PRODUCT = 'productType=USDT-FUTURES';
/** history-fund-rate caps pageSize at 100. */
const PAGE_SIZE = 100;
const DEFAULT_INTERVAL = 8;

export interface BitgetEnvelope<T> {
  code: string;
  msg: string;
  data: T;
}
export interface BitgetCurrentRate {
  symbol: string;
  fundingRate: string;
  fundingRateInterval?: string;
  /** Unix ms as a string. */
  nextUpdate?: string;
}
export interface BitgetTicker {
  symbol: string;
  markPrice?: string;
  lastPr?: string;
}
export interface BitgetHistoryRow {
  symbol: string;
  fundingRate: string;
  /** Unix ms as a string. */
  fundingTime: string;
}

/** Bitget signals errors with a non-'00000' code (normally alongside HTTP 400, which fetchJson already rejects). */
export function unwrap<T>(env: BitgetEnvelope<T>): T {
  if (env.code !== '00000') throw new UpstreamError(`bitget: ${env.code} ${env.msg}`);
  return env.data;
}

export function normalizeBitgetCurrent(rate: BitgetEnvelope<BitgetCurrentRate[]>, ticker: BitgetEnvelope<BitgetTicker[]> | null): CurrentFunding {
  const r = unwrap(rate)[0];
  if (!r) throw new UpstreamError('bitget: empty funding response');
  const intervalHours = validIntervalHours(num(r.fundingRateInterval), DEFAULT_INTERVAL);
  const t = ticker ? unwrap(ticker)[0] : undefined;
  const fr = num(r.fundingRate); // decimal per settlement
  return {
    currentApr: fr === null ? null : annualize(fr, intervalHours),
    intervalHours,
    nextFundingTime: num(r.nextUpdate),
    markPrice: num(t?.markPrice) ?? num(t?.lastPr),
  };
}

export function normalizeBitgetHistory(rows: readonly BitgetHistoryRow[]): FundingPoint[] {
  return rows
    .map((r) => ({ time: Number(r.fundingTime), rate: Number(r.fundingRate) }))
    .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.rate));
}

export const bitget: VenueAdapter = {
  venue: 'bitget',
  defaultIntervalHours: DEFAULT_INTERVAL,
  marketUrl: ({ symbol }) => `https://www.bitget.com/futures/usdt/${symbol}`,

  async fetchCurrent({ symbol }) {
    const [rate, ticker] = await Promise.all([
      fetchJson<BitgetEnvelope<BitgetCurrentRate[]>>(`${BASE}/current-fund-rate?symbol=${symbol}&${PRODUCT}`),
      fetchJson<BitgetEnvelope<BitgetTicker[]>>(`${BASE}/ticker?symbol=${symbol}&${PRODUCT}`).catch(() => null),
    ]);
    return normalizeBitgetCurrent(rate, ticker);
  },

  async fetchHistory({ symbol }, startMs) {
    // No time filter on this endpoint: walk pages newest-first until we're past the window start.
    const rows: BitgetHistoryRow[] = [];
    for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
      const q = `symbol=${symbol}&${PRODUCT}&pageSize=${PAGE_SIZE}&pageNo=${pageNo}`;
      const batch = unwrap(await fetchJson<BitgetEnvelope<BitgetHistoryRow[]>>(`${BASE}/history-fund-rate?${q}`)) ?? [];
      rows.push(...batch);
      const oldest = batch.at(-1);
      if (batch.length < PAGE_SIZE || !oldest || Number(oldest.fundingTime) <= startMs) break;
    }
    const points = normalizeBitgetHistory(rows);
    return { points, intervalHours: inferIntervalHours(points, DEFAULT_INTERVAL) };
  },
};
