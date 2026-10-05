import {
  breakEvenDays,
  breakEvenFundingApr,
  loopCost,
  perpCost,
  rateToApr,
  representativeFunding,
  VENUES,
  type CostBreakdown,
  type MarketSnapshot,
  type Venue,
  type VenueFunding,
} from "@skate/sdk";

export const HOLD_OPTIONS = [
  { days: 1, label: "1d" },
  { days: 7, label: "7d" },
  { days: 30, label: "30d" },
  { days: 90, label: "90d" },
  { days: 365, label: "1y" },
] as const;

export type FeeMap = Record<Venue, number>;
export const defaultFees = (): FeeMap =>
  Object.fromEntries(Object.entries(VENUES).map(([k, v]) => [k, v.takerFeeBps])) as FeeMap;

/** Borrow APR (simple, per year) from a snapshot; loopCost wants a simple rate. */
export const snapBorrowApr = (s: MarketSnapshot) => rateToApr(s.borrowRatePerSecond);
/**
 * Average swap cost per side in bps for a round trip. While the price is frozen the entry swap pays the closed-market
 * surcharge; the exit is assumed to happen in market hours, so the surcharge is spread over both sides.
 */
export const snapSwapBps = (s: MarketSnapshot) => s.swapFeeBps + (s.priceStale ? s.staleSwapFeeBps / 2 : 0);

export interface CompareInput {
  equityUsd: number;
  leverage: number;
  holdDays: number;
  borrowApr: number;
  swapCostBps: number;
  fees: FeeMap;
}

export interface VenueRow {
  funding: VenueFunding;
  name: string;
  rate: number | null;
  perp: CostBreakdown | null;
  /** perp.total − loop.total; positive = Skate is cheaper. */
  savings: number | null;
  breakEvenDays: number | null;
}

export function compareVenues(rows: VenueFunding[], i: CompareInput) {
  const loopIn = { equityUsd: i.equityUsd, leverage: i.leverage, borrowApr: i.borrowApr, swapCostBps: i.swapCostBps };
  const loop = loopCost({ ...loopIn, holdDays: i.holdDays });
  const breakEvenApr = breakEvenFundingApr(i.borrowApr, i.leverage);
  const venues: VenueRow[] = rows.map((f) => {
    const rate = representativeFunding(f, i.holdDays);
    const fee = i.fees[f.venue] ?? VENUES[f.venue]?.takerFeeBps ?? 0;
    const perpIn = { equityUsd: i.equityUsd, leverage: i.leverage, fundingApr: rate ?? 0, takerFeeBps: fee };
    const perp = rate === null ? null : perpCost({ ...perpIn, holdDays: i.holdDays });
    return {
      funding: f,
      name: VENUES[f.venue]?.name ?? f.venue,
      rate,
      perp,
      savings: perp ? perp.total - loop.total : null,
      breakEvenDays: rate === null ? null : breakEvenDays(loopIn, perpIn),
    };
  });
  const priced = venues.filter((v) => v.perp);
  const cheapest = priced.reduce<VenueRow | null>((a, b) => (!a || b.perp!.total < a.perp!.total ? b : a), null);
  const priciest = priced.reduce<VenueRow | null>((a, b) => (!a || b.perp!.total > a.perp!.total ? b : a), null);
  return { loop, breakEvenApr, venues, cheapest, priciest };
}

/** Annual carry on equity (no trading fees): what the hero and market rows quote. */
export const loopCarryOnEquity = (borrowApr: number, leverage: number) => borrowApr * Math.max(leverage - 1, 0);
export const perpCarryOnEquity = (fundingApr: number, leverage: number) => fundingApr * leverage;

/** A leverage that's valid for the market: 3× where possible, otherwise the slider cap rounded down. */
export const referenceLeverage = (recommendedMax: number) => Math.min(3, Math.floor(recommendedMax * 10) / 10);

/** Cheapest venue by 30-day funding (falls back to 7d / current). */
export function cheapestFunding(rows: VenueFunding[] | undefined) {
  let best: { row: VenueFunding; apr: number } | null = null;
  for (const r of rows ?? []) {
    const apr = r.apr30d ?? r.apr7d ?? r.currentApr;
    if (apr === null) continue;
    if (!best || apr < best.apr) best = { row: r, apr };
  }
  return best;
}
