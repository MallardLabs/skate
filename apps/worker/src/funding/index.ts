import { MARKETS } from '../assets';
import { cached, type WaitUntil } from '../cache';
import { errorMessage } from '../http';
import type { FundingResponse, Venue, VenueFunding } from '../types';
import { arcus } from '../venues/arcus';
import { binance, INTERVAL_UNKNOWN_NOTE } from '../venues/binance';
import { bitget } from '../venues/bitget';
import { hyperliquid } from '../venues/hyperliquid';
import { lighter } from '../venues/lighter';
import type { CurrentFunding, VenueAdapter, VenueMarket } from '../venues/types';
import { DAY_MS, HOUR_MS, windowApr } from './math';

export const ADAPTERS: Record<Venue, VenueAdapter> = { hyperliquid, lighter, arcus, binance, bitget };

/** Current rates move every few seconds but venues rate-limit per IP. */
export const CURRENT_TTL_S = 120;
/** Trailing averages barely move within half an hour, and history calls are the expensive ones. */
export const HISTORY_TTL_S = 1800;
/** How long past their TTL cached rates may still be served while they refresh. */
export const CURRENT_STALE_S = 900;
export const HISTORY_STALE_S = 6 * 3600;
/**
 * How long a failed call is answered from its error instead of asking the venue again. Binance and Bitget refuse
 * Worker egress outright (the web then asks them from the browser), and the others rate-limit per IP.
 */
export const CURRENT_FAIL_S = 60;
export const HISTORY_FAIL_S = 600;

export interface HistoryAprs {
  apr7d: number | null;
  apr30d: number | null;
  /** The settlement interval the history shows (hours), for a row whose current call failed (2026-10-29 D-22). */
  intervalHours?: number;
  notes?: string[];
}

export async function getFunding(assets: readonly string[], ctx?: WaitUntil): Promise<FundingResponse> {
  const entries = await Promise.all(
    assets.map(async (asset) => {
      const venues = Object.entries(MARKETS[asset] ?? {}) as [Venue, VenueMarket][];
      const rows = await Promise.all(venues.map(([venue, market]) => venueFunding(ADAPTERS[venue], asset, market, ctx)));
      return [asset, rows] as const;
    }),
  );
  return { updatedAt: Date.now(), assets: Object.fromEntries(entries) };
}

/** Never throws: failures land in `error` / notes so one venue can't sink the response. */
export async function venueFunding(adapter: VenueAdapter, asset: string, market: VenueMarket, ctx?: WaitUntil): Promise<VenueFunding> {
  const key = `${adapter.venue}:${asset}`;
  const [current, history] = await Promise.allSettled([
    // Stale-while-revalidate: once a venue has answered, callers never wait on it again; a background load refreshes.
    // A failure is remembered (with its error) for CURRENT_FAIL_S / HISTORY_FAIL_S.
    cached(`current:v1:${key}`, CURRENT_TTL_S, () => adapter.fetchCurrent(market, ctx), {
      ctx,
      staleSeconds: CURRENT_STALE_S,
      failSeconds: CURRENT_FAIL_S,
    }),
    cached(`history:v1:${key}`, HISTORY_TTL_S, () => historyAprs(adapter, market, Date.now(), ctx), {
      ctx,
      staleSeconds: HISTORY_STALE_S,
      failSeconds: HISTORY_FAIL_S,
    }),
  ]);

  const base = {
    venue: adapter.venue,
    asset,
    symbol: market.symbol,
    marketUrl: adapter.marketUrl(market),
  };
  const hist: HistoryAprs =
    history.status === 'fulfilled'
      ? history.value
      : { apr7d: null, apr30d: null, notes: [`History unavailable: ${errorMessage(history.reason)}`] };

  if (current.status === 'rejected') {
    return {
      ...base,
      currentApr: null,
      apr7d: hist.apr7d,
      apr30d: hist.apr30d,
      intervalHours: hist.intervalHours ?? adapter.defaultIntervalHours,
      nextFundingTime: null,
      markPrice: null,
      ...withNotes(hist.notes),
      error: errorMessage(current.reason),
    };
  }

  const cur: CurrentFunding = current.value;
  // Binance answers without an interval when /fundingInfo fails; its 8h stand-in would show, and step the next
  // settlement, wrong for a 4h or 1h symbol, so take the interval history settles at, as a failed call does.
  const intervalHours = cur.notes?.includes(INTERVAL_UNKNOWN_NOTE)
    ? (hist.intervalHours ?? adapter.defaultIntervalHours)
    : cur.intervalHours;
  return {
    ...base,
    currentApr: cur.currentApr,
    apr7d: hist.apr7d,
    apr30d: hist.apr30d,
    intervalHours,
    nextFundingTime: rollForward(cur.nextFundingTime, intervalHours, Date.now()),
    markPrice: cur.markPrice,
    ...withNotes([...(cur.notes ?? []), ...(hist.notes ?? [])]),
  };
}

export async function historyAprs(adapter: VenueAdapter, market: VenueMarket, nowMs: number, ctx?: WaitUntil): Promise<HistoryAprs> {
  // Fetch slightly more than 30 days so the first in-window settlement is never cut off by clock skew.
  const history = await adapter.fetchHistory(market, nowMs - 30 * DAY_MS - HOUR_MS, nowMs, ctx);
  const w7 = windowApr(history.points, nowMs, 7, history.intervalHours);
  const w30 = windowApr(history.points, nowMs, 30, history.intervalHours);
  const notes = [...(history.notes ?? [])];
  if (w30.apr !== null && w30.coveredDays < 29) notes.push(`Only ${w30.coveredDays.toFixed(1)} days of funding history`);
  return { apr7d: w7.apr, apr30d: w30.apr, intervalHours: history.intervalHours, ...withNotes(notes) };
}

/** A cached current result may outlive its `nextFundingTime`; step it forward by whole intervals. */
export function rollForward(nextMs: number | null, intervalHours: number, nowMs: number): number | null {
  if (nextMs === null || nextMs > nowMs) return nextMs;
  const step = intervalHours * HOUR_MS;
  return nextMs + Math.ceil((nowMs - nextMs + 1) / step) * step;
}

function withNotes(notes: readonly string[] | undefined): { notes?: string[] } {
  return notes && notes.length ? { notes: [...notes] } : {};
}
