import { planRepay, planWithdraw, widestExitDeviationBps, type MarketSnapshot, type RepayPlan, type TrimParams, type UserPosition } from "@skate/sdk";

/*
 * Exits when the oracle sits far above the pool (a frozen price, or a stock's issuer pausing it): the SDK's default
 * sale limit (1.5% under the oracle) refuses long before the account's 20% does. The user may opt into the widest
 * limit the account takes, with the worst case shown (B:L-12). Past that, nothing can sell through the account, but a
 * position can still be wound down with no sale (B:M-2): take collateral out, sell it anywhere, repay with the USDG,
 * again.
 */

/** A sale's planner options: the widest oracle limit the account takes when the user asked for it, else the default. */
export const wideExit = (wide: boolean): { maxOracleDeviationBps?: number } =>
  wide ? { maxOracleDeviationBps: widestExitDeviationBps() } : {};

/** How far under the trim line (or the LLTV, without trims) a no-sale withdrawal leaves the position, in WAD. */
export const WITHDRAW_HEADROOM = 5n * 10n ** 16n; // 5 LTV points

/**
 * The LTV a no-sale withdrawal aims for: WITHDRAW_HEADROOM under the trim line, or under the LLTV without trims. Under
 * `held` too when its line is lower: a contract the account still authorizes trims there until someone syncs, and an
 * older factory may have listed one up to 10 points before liquidation.
 */
export const withdrawTarget = (snap: Pick<MarketSnapshot, "trims" | "market">, held?: Pick<TrimParams, "preLltv">): bigint => {
  const line = snap.trims ? snap.trims.preLltv : snap.market.params.lltv;
  return (held && held.preLltv < line ? held.preLltv : line) - WITHDRAW_HEADROOM;
};

/**
 * One round's withdrawal: the most collateral that keeps the position at withdrawTarget at the oracle price (or all of
 * it once there's no debt). Null when there's nothing to take, or the trims couldn't be read.
 */
export function exitWithdraw(
  snap: MarketSnapshot,
  position: UserPosition,
  fees: { tradeFeeBps: number; accountVersion?: number },
  held?: TrimParams,
): RepayPlan | null {
  try {
    return planWithdraw({ snap, position, targetLtv: withdrawTarget(snap, held), ...fees });
  } catch {
    return null;
  }
}

/** Repay what the wallet holds (when it can't cover the whole debt), keeping the collateral. Null with nothing to repay. */
export function partialRepay(snap: MarketSnapshot, position: UserPosition, balance: bigint): RepayPlan | null {
  if (balance <= 0n || position.borrowShares === 0n) return null;
  try {
    return planRepay({ snap, position, repayAssets: balance < position.debt ? balance : position.debt });
  } catch {
    return null;
  }
}
