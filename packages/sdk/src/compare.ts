/**
 * Cost of a leveraged long: a Morpho loop versus a perpetual future.
 *
 * Loop: you own `L × equity` of the asset and owe `(L − 1) × equity` in USDG, so interest is paid only on the
 * borrowed part, and it compounds as Morpho's debt does. Perp: funding is paid as it goes on the full `L × equity`
 * notional, so it stays simple. Both trade the whole notional each way: a loop opened from a USDG deposit buys
 * deposit and borrow together and a close sells it all. Rates are decimals per year (0.05 = 5%; the loop's is the
 * continuously compounded rate rateToApr gives); positive funding means longs pay.
 */

export type Venue = "hyperliquid" | "lighter" | "arcus" | "binance" | "bitget";

/** Shape served by the Skate worker's GET /v1/funding (apps/worker/src/types.ts). */
export interface VenueFunding {
  venue: Venue;
  asset: string;
  symbol: string;
  marketUrl: string;
  currentApr: number | null;
  apr7d: number | null;
  apr30d: number | null;
  intervalHours: number;
  nextFundingTime: number | null;
  markPrice: number | null;
  notes?: string[];
  error?: string;
}

export interface FundingResponse {
  updatedAt: number;
  assets: Record<string, VenueFunding[]>;
}

export interface VenueInfo {
  name: string;
  /**
   * Assumed taker fee per side in bps, at the base (no-volume) tier. Editable in the UI; check each venue's fee page
   * before relying on it.
   */
  takerFeeBps: number;
  feeNote: string;
}

export const VENUES: Record<Venue, VenueInfo> = {
  hyperliquid: { name: "Hyperliquid", takerFeeBps: 4.5, feeNote: "Base tier; HIP-3 equity dexes may add deployer fees" },
  lighter: { name: "Lighter", takerFeeBps: 0, feeNote: "Standard accounts trade fee-free" },
  arcus: { name: "Arcus", takerFeeBps: 5, feeNote: "Assumed; invite-only, fee schedule not public" },
  binance: { name: "Binance", takerFeeBps: 5, feeNote: "USDⓈ-M regular tier" },
  bitget: { name: "Bitget", takerFeeBps: 6, feeNote: "USDT-M base tier" },
};

export interface CostBreakdown {
  /** Interest or funding over the holding period, in USD. */
  carry: number;
  /** Entry + exit trading costs, in USD. */
  trading: number;
  total: number;
  /** total as a fraction of equity, annualized over the holding period. */
  annualizedOnEquity: number;
}

const breakdown = (carry: number, trading: number, equity: number, days: number): CostBreakdown => ({
  carry,
  trading,
  total: carry + trading,
  annualizedOnEquity: equity > 0 && days > 0 ? ((carry + trading) / equity) * (365 / days) : 0,
});

export interface LoopCostInput {
  equityUsd: number;
  leverage: number;
  holdDays: number;
  /** Morpho's borrow rate per year, continuously compounded (rateToApr of its per-second rate). */
  borrowApr: number;
  /** Swap fee + expected slippage per side, in bps of the swapped amount (the whole notional). */
  swapCostBps: number;
}

/** Interest on `borrowed` over `days` at `apr`, compounding as Morpho's debt does. */
const loopInterest = (borrowed: number, apr: number, days: number) => borrowed * Math.expm1(apr * (days / 365));

/** Loop: compounding interest on the borrowed (L−1)×equity; the whole L×equity swapped on open and on close. */
export function loopCost(i: LoopCostInput): CostBreakdown {
  const borrowed = i.equityUsd * Math.max(i.leverage - 1, 0);
  const carry = loopInterest(borrowed, i.borrowApr, i.holdDays);
  const trading = 2 * i.equityUsd * i.leverage * (i.swapCostBps / 10_000);
  return breakdown(carry, trading, i.equityUsd, i.holdDays);
}

export interface PerpCostInput {
  equityUsd: number;
  leverage: number;
  holdDays: number;
  fundingApr: number;
  takerFeeBps: number;
}

/** Perp: funding on the full L×equity notional; taker fees on the notional on open and on close. */
export function perpCost(i: PerpCostInput): CostBreakdown {
  const notional = i.equityUsd * i.leverage;
  const carry = notional * i.fundingApr * (i.holdDays / 365);
  const trading = 2 * notional * (i.takerFeeBps / 10_000);
  return breakdown(carry, trading, i.equityUsd, i.holdDays);
}

/**
 * Funding APR above which the loop's carry is cheaper over a hold of `holdDays`: the loop's compounded interest per
 * year held, × (L − 1) / L. With no hold (the default) that's borrowApr × (L − 1) / L.
 * Example: 6.5% borrow at 3x breaks even against 4.33% funding.
 */
export function breakEvenFundingApr(borrowApr: number, leverage: number, holdDays = 0) {
  if (leverage <= 1) return 0;
  const years = holdDays / 365;
  const growth = years > 0 ? Math.expm1(borrowApr * years) / years : borrowApr;
  return (growth * (leverage - 1)) / leverage;
}

/**
 * Holding period (days) after which the loop is cheaper overall, or null if it never is / always is. The loop's
 * interest compounds, so over very long holds it catches up with the perp's simple funding again: this is the first
 * day the loop is cheaper.
 */
export function breakEvenDays(loop: Omit<LoopCostInput, "holdDays">, perp: Omit<PerpCostInput, "holdDays">) {
  const borrowed = loop.equityUsd * Math.max(loop.leverage - 1, 0);
  const perpDaily = perp.equityUsd * perp.leverage * perp.fundingApr / 365;
  const loopFixed = loopCost({ ...loop, holdDays: 0 }).trading;
  const perpFixed = perpCost({ ...perp, holdDays: 0 }).trading;
  const fixedGap = loopFixed - perpFixed; // what the loop costs extra up front
  const loopDaily = (borrowed * loop.borrowApr) / 365; // the loop's interest on its first day
  if (perpDaily - loopDaily <= 0) return fixedGap <= 0 ? 0 : null;
  if (fixedGap <= 0) return 0;
  // What the loop has saved by day d. It grows while the perp's daily funding beats the loop's daily interest and
  // peaks where they're equal; then compounding wins.
  const saved = (d: number) => perpDaily * d - loopInterest(borrowed, loop.borrowApr, d) - fixedGap;
  const dailyRate = loop.borrowApr / 365;
  if (loopDaily <= 0) return fixedGap / perpDaily;
  const peak = Math.log(perpDaily / loopDaily) / dailyRate;
  if (saved(peak) < 0) return null;
  let lo = 0;
  let hi = peak;
  for (let k = 0; k < 200 && hi - lo > 1e-9; k++) {
    const mid = (lo + hi) / 2;
    if (saved(mid) >= 0) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Pick the rate to compare against for a holding period: short holds use the live rate, longer holds averages. A venue
 * without history has no rate for a longer hold: one hour's funding swings too much to stand in for a month's.
 */
export function representativeFunding(f: VenueFunding, holdDays: number): number | null {
  if (holdDays <= 2) return f.currentApr ?? f.apr7d ?? f.apr30d;
  if (holdDays <= 14) return f.apr7d ?? f.apr30d;
  return f.apr30d ?? f.apr7d;
}
