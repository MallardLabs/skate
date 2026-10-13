/*
 * Yield loops (Earn): deposit a yield-bearing dollar, borrow USDG against it and buy more of it. Every rate is a
 * yearly decimal (0.05 = 5%). Fees are one-off and left out: these are the rates the position runs at.
 */

/** The leverage Earn's headline quotes, and where its widget starts. */
export const EARN_REF_LEV = 5;

/** EARN_REF_LEV where the market allows it, else its slider cap rounded down to 0.1×. */
export const earnRefLeverage = (recommendedMax: number) => Math.min(EARN_REF_LEV, Math.floor(recommendedMax * 10) / 10);

/** Yield on equity at leverage L: the collateral earns on L times the deposit, the debt costs on L − 1. */
export const netApy = (yieldApy: number, borrowApy: number, L: number) => yieldApy * L - borrowApy * Math.max(L - 1, 0);

/** The borrow rate at which the loop earns nothing: yield·L / (L − 1). Infinity without debt. */
export const breakEvenBorrow = (yieldApy: number, L: number) => (L > 1 ? (yieldApy * L) / (L - 1) : Number.POSITIVE_INFINITY);

/** Borrow rates this close under break-even count as "near": a small rise and the loop loses money. */
export const NEAR_BREAK_EVEN = 0.005;

/**
 * A loop's main risk is the borrow rate, not the price: "loses" once the rate is at or past break-even (net APY ≤ 0),
 * "near" within NEAR_BREAK_EVEN of it, otherwise null.
 */
export function rateRisk(yieldApy: number, borrowApy: number, L: number): "loses" | "near" | null {
  if (netApy(yieldApy, borrowApy, L) <= 0) return "loses";
  return breakEvenBorrow(yieldApy, L) - borrowApy <= NEAR_BREAK_EVEN ? "near" : null;
}

/**
 * How far the token's oracle price can fall before liquidation at leverage L: 1 − (L − 1) / (L·LLTV). For a yield
 * token the oracle is its issuer's exchange rate, so this is the rate falling, not the pool. null without debt.
 */
export const liqDrop = (L: number, lltv: number) => (L > 1 ? 1 - (L - 1) / (L * lltv) : null);

/** The price that liquidates a loop at leverage L, from today's price. null without debt. */
export function liqPriceAt(price: number, L: number, lltv: number): number | null {
  const d = liqDrop(L, lltv);
  return d === null ? null : price * (1 - d);
}

/** How long since `ms`: "30d", "5h" under a day, "12m" under an hour. */
export function heldFor(ms: number, now = Date.now()): string {
  const min = Math.max(0, now - ms) / 60_000;
  if (min < 60) return `${Math.max(1, Math.round(min))}m`;
  return min < 24 * 60 ? `${Math.round(min / 60)}h` : `${Math.round(min / 1440)}d`;
}
