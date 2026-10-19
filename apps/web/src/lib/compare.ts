import {
  breakEvenDays,
  breakEvenFundingApr,
  effectiveBorrowRate,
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

/** What the rate helpers read from a market: its borrow rate, skate9's cut and the pool fee. */
export type RateInputs = Pick<MarketSnapshot, "borrowRatePerSecond" | "borrowApy" | "skateFeeBps" | "swapFeeBps">;

/**
 * Borrow APR (simple, per year) a skate9 position pays: Morpho's rate plus skate9's share of it. Every cost and
 * "% cheaper" uses this, so the fee is always in the comparison. loopCost wants a simple rate.
 */
export const snapBorrowApr = (s: RateInputs) => effectiveBorrowRate(rateToApr(s.borrowRatePerSecond), s.skateFeeBps);
/** Borrow APY a skate9 position pays, skate9's share included. */
export const paidBorrowApy = (s: RateInputs) => effectiveBorrowRate(s.borrowApy, s.skateFeeBps);
/** skate9's share of the borrow APY on its own (0 without accounts). */
export const skateShareApy = (s: RateInputs) => (s.borrowApy * s.skateFeeBps) / 10_000;
/** Swap cost per side in bps: the pool's LP fee. Price impact depends on size and is shown in the trade preview. */
export const snapSwapBps = (s: RateInputs) => s.swapFeeBps;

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
