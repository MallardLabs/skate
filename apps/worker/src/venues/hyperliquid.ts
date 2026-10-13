import { cached, type WaitUntil } from '../cache';
import { num, postJson, UpstreamError } from '../http';
import { annualize, nextHour, type FundingPoint } from '../funding/math';
import { MAX_PAGES, type CurrentFunding, type VenueAdapter } from './types';

const API = 'https://api.hyperliquid.xyz/info';
/** fundingHistory returns at most 500 rows per call. */
const PAGE_SIZE = 500;

export type HlMetaAndAssetCtxs = [
  { universe: { name: string }[] },
  { funding: string; markPx?: string | null; oraclePx?: string | null }[],
];
export interface HlFundingRow {
  coin: string;
  fundingRate: string;
  time: number;
}

/** 'xyz:NVDA' → 'xyz' (HIP-3 builder dex); 'BTC' → '' (main dex). */
export function dexOf(symbol: string): string {
  const i = symbol.indexOf(':');
  return i < 0 ? '' : symbol.slice(0, i);
}

export function normalizeHyperliquidCurrent(raw: HlMetaAndAssetCtxs, symbol: string, nowMs: number): CurrentFunding {
  const [meta, ctxs] = raw;
  const i = meta.universe.findIndex((u) => u.name === symbol);
  const ctx = i >= 0 ? ctxs[i] : undefined;
  if (!ctx) throw new UpstreamError(`hyperliquid: ${symbol} not listed`);
  // `funding` is the predicted decimal rate for the current 1h period.
  const rate = num(ctx.funding);
  return {
    currentApr: rate === null ? null : annualize(rate, 1),
    intervalHours: 1,
    nextFundingTime: nextHour(nowMs),
    markPrice: num(ctx.markPx),
  };
}

export function normalizeHyperliquidHistory(rows: readonly HlFundingRow[]): FundingPoint[] {
  return rows.map((r) => ({ time: r.time, rate: Number(r.fundingRate) })).filter((p) => Number.isFinite(p.rate));
}

function loadMeta(dex: string, ctx?: WaitUntil): Promise<HlMetaAndAssetCtxs> {
  // One call covers every market on the dex; memory-only cache dedupes concurrent assets.
  return cached(`bulk:hyperliquid:meta:${dex}`, 60, () => postJson<HlMetaAndAssetCtxs>(API, dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' }), { edge: false, ctx });
}

export const hyperliquid: VenueAdapter = {
  venue: 'hyperliquid',
  defaultIntervalHours: 1,
  marketUrl: ({ symbol }) => `https://app.hyperliquid.xyz/trade/${symbol}`,

  async fetchCurrent({ symbol }, ctx) {
    return normalizeHyperliquidCurrent(await loadMeta(dexOf(symbol), ctx), symbol, Date.now());
  },

  async fetchHistory({ symbol }, startMs, endMs) {
    const rows: HlFundingRow[] = [];
    let cursor = startMs;
    for (let page = 0; page < MAX_PAGES && cursor <= endMs; page++) {
      const batch = await postJson<HlFundingRow[]>(API, { type: 'fundingHistory', coin: symbol, startTime: cursor, endTime: endMs });
      rows.push(...batch);
      const last = batch.at(-1);
      if (batch.length < PAGE_SIZE || !last) break;
      cursor = last.time + 1; // ascending order; resume just after the last row
    }
    return { points: normalizeHyperliquidHistory(rows), intervalHours: 1 };
  },
};
