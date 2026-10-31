import type { WaitUntil } from '../cache';
import type { Venue } from '../types';
import type { FundingPoint } from '../funding/math';

/** A venue's market for one asset. `id` is only used by venues that address markets numerically (Lighter). */
export interface VenueMarket {
  symbol: string;
  id?: number;
}

export interface CurrentFunding {
  /**
   * Annualized, simple. Each adapter takes its venue's rate basis on trust (2026-10-29 D-24): Lighter's current
   * `rate` is an 8h-equivalent decimal though it settles hourly (x 3 x 365); Arcus's and Hyperliquid's are hourly
   * decimals (x 8760); Binance's and Bitget's are per settlement at the interval they report. test/venues.test.ts
   * pins what the recorded answers in test/fixtures can show; the rest is unverified.
   */
  currentApr: number | null;
  intervalHours: number;
  nextFundingTime: number | null;
  markPrice: number | null;
  notes?: string[];
}

export interface FundingHistory {
  /** Settled payments, any order. Rates are decimals per settlement, positive = longs pay. */
  points: FundingPoint[];
  /** Settlement interval used to measure coverage at the start of the history. */
  intervalHours: number;
  notes?: string[];
}

export interface VenueAdapter {
  venue: Venue;
  defaultIntervalHours: number;
  marketUrl(market: VenueMarket): string;
  /** `ctx` is the current request's context; pass it to `cached` so in-flight dedupe stays within this request. */
  fetchCurrent(market: VenueMarket, ctx?: WaitUntil): Promise<CurrentFunding>;
  /** All settlements in [startMs, endMs], following the venue's pagination. */
  fetchHistory(market: VenueMarket, startMs: number, endMs: number, ctx?: WaitUntil): Promise<FundingHistory>;
}

/** Upper bound on pages per history fetch, so a misbehaving API can't loop us forever. */
export const MAX_PAGES = 10;
