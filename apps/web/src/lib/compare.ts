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

/** What the rate helpers read from a market: its borrow rate, the pool fee and skate9's fee on each trade. */
export type RateInputs = Pick<MarketSnapshot, "borrowRatePerSecond" | "borrowApy" | "swapFeeBps" | "tradeFeeBps">;

/**
 * Borrow rate per year a skate9 position pays: Morpho's per-second rate × a year, not yet compounded. loopCost
 * compounds it over the hold, as Morpho's debt does.
 */
export const snapBorrowApr = (s: RateInputs) => rateToApr(s.borrowRatePerSecond);
/**
 * Swap cost per side in bps of the whole position: the pool's LP fee. Price impact depends on size and is shown in the
 * trade preview.
 */
export const snapSwapBps = (s: RateInputs) => s.swapFeeBps;

export interface CompareInput {
  equityUsd: number;
  leverage: number;
  holdDays: number;
  borrowApr: number;
  swapCostBps: number;
  /** skate9's fee on each trade, in bps of the notional, paid on open and on close. */
  tradeFeeBps?: number;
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

/**
 * skate9's fee on opening and closing: a share of the whole position each way, like a perp's taker fee. The pool's fee
 * in loopCost is on the same base: a USDG deposit is bought along with the borrow, and closing sells it all.
 */
const tradeFeeUsd = (i: Pick<CompareInput, "equityUsd" | "leverage" | "tradeFeeBps">) =>
  2 * i.equityUsd * i.leverage * ((i.tradeFeeBps ?? 0) / 10_000);

/** loopCost with skate9's fee on each trade added to its trading costs (the pool's fee is already there). */
export function loopCostWithFee(i: Parameters<typeof loopCost>[0] & Pick<CompareInput, "tradeFeeBps">): CostBreakdown {
  const c = loopCost(i);
  const trading = c.trading + tradeFeeUsd(i);
  const total = c.carry + trading;
  return { carry: c.carry, trading, total, annualizedOnEquity: i.equityUsd > 0 && i.holdDays > 0 ? (total / i.equityUsd) * (365 / i.holdDays) : 0 };
}

export function compareVenues(rows: VenueFunding[], i: CompareInput) {
  const loopIn = { equityUsd: i.equityUsd, leverage: i.leverage, borrowApr: i.borrowApr, swapCostBps: i.swapCostBps };
  const loop = loopCostWithFee({ ...loopIn, holdDays: i.holdDays, tradeFeeBps: i.tradeFeeBps });
  const feeBps = i.tradeFeeBps ?? 0;
  const breakEvenApr = breakEvenFundingApr(i.borrowApr, i.leverage, i.holdDays);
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
      // skate9's fee is on the same notional as the taker fee, so it nets off the perp's fixed costs.
      breakEvenDays: rate === null ? null : breakEvenDays(loopIn, { ...perpIn, takerFeeBps: fee - feeBps }),
    };
  });
  const priced = venues.filter((v) => v.perp);
  const cheapest = priced.reduce<VenueRow | null>((a, b) => (!a || b.perp!.total < a.perp!.total ? b : a), null);
  const priciest = priced.reduce<VenueRow | null>((a, b) => (!a || b.perp!.total > a.perp!.total ? b : a), null);
  return { loop, breakEvenApr, venues, cheapest, priciest };
}

/**
 * Annual carry on equity (no trading fees): what the hero and market rows quote, as a rate beside the perp's funding
 * rate. Not compounded: loopCost compounds it for a given hold.
 */
export const loopCarryOnEquity = (borrowApr: number, leverage: number) => borrowApr * Math.max(leverage - 1, 0);
export const perpCarryOnEquity = (fundingApr: number, leverage: number) => fundingApr * leverage;

/** A leverage that's valid for the market: 3× where possible, otherwise the slider cap rounded down. */
export const referenceLeverage = (recommendedMax: number) => Math.min(3, Math.floor(recommendedMax * 10) / 10);
