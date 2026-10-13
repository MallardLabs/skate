/**
 * Cost of a leveraged long: a Morpho loop versus a perpetual future.
 *
 * Loop: you own `L × equity` of the asset and owe `(L − 1) × equity` in USDG, so interest is paid only on the
 * borrowed part. Perp: funding is paid on the full `L × equity` notional. Rates are decimals per year
 * (0.05 = 5%); positive funding means longs pay.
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
  borrowApr: number;
  /** Swap fee + expected slippage per side, in bps of the swapped amount. */
  swapCostBps: number;
}

/** Loop: interest on the borrowed (L−1)×equity; swaps of the borrowed amount on open and on close. */
export function loopCost(i: LoopCostInput): CostBreakdown {
  const borrowed = i.equityUsd * Math.max(i.leverage - 1, 0);
  const carry = borrowed * i.borrowApr * (i.holdDays / 365);
  const trading = 2 * borrowed * (i.swapCostBps / 10_000);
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
 * Funding APR above which the loop's carry is cheaper: borrowApr × (L − 1) / L.
 * Example: 6.5% borrow at 3x breaks even against 4.33% funding.
 */
export const breakEvenFundingApr = (borrowApr: number, leverage: number) =>
  leverage <= 1 ? 0 : (borrowApr * (leverage - 1)) / leverage;

/** Holding period (days) after which the loop is cheaper overall, or null if it never is / always is. */
export function breakEvenDays(loop: Omit<LoopCostInput, "holdDays">, perp: Omit<PerpCostInput, "holdDays">) {
  const loopDaily = loop.equityUsd * Math.max(loop.leverage - 1, 0) * loop.borrowApr / 365;
  const perpDaily = perp.equityUsd * perp.leverage * perp.fundingApr / 365;
  const loopFixed = loopCost({ ...loop, holdDays: 0 }).trading;
  const perpFixed = perpCost({ ...perp, holdDays: 0 }).trading;
  const dailyEdge = perpDaily - loopDaily; // what the loop saves per day
  const fixedGap = loopFixed - perpFixed; // what the loop costs extra up front
  if (dailyEdge <= 0) return fixedGap <= 0 ? 0 : null;
  return Math.max(fixedGap / dailyEdge, 0);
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
