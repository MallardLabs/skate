// Pure logic for the rate keeper (unit-tested): Morpho's AdaptiveCurveIrm in floating point, and the move that puts a
// market's borrow APY on its target.
import type { RateAction } from '../types';
import { RATE_LIMITS, type RateLimits } from './config';

const YEAR = 365 * 24 * 60 * 60;

/** AdaptiveCurveIrm's constants (morpho-blue-irm v1.0.0 ConstantsLib), per second where they are rates. */
export const IRM = {
  targetUtilization: 0.9,
  curveSteepness: 4,
  adjustmentSpeed: 50 / YEAR,
  initialRateAtTarget: 0.04 / YEAR,
  minRateAtTarget: 0.001 / YEAR,
  maxRateAtTarget: 2 / YEAR,
} as const;

/** Per-second rate for an APY, and back. Morpho compounds per second, so APY = e^(rate × year) − 1. */
export const apyToRate = (apy: number) => Math.log1p(apy) / YEAR;
export const rateToApy = (rate: number) => Math.expm1(rate * YEAR);

/** The IRM's error: −1 at 0% utilization, 0 at the 90% target, 1 at 100%. */
export function irmError(utilization: number): number {
  const t = IRM.targetUtilization;
  return utilization > t ? (utilization - t) / (1 - t) : (utilization - t) / t;
}

/** The borrow rate for a rate at target: rateAtTarget/4 at 0% utilization, ×1 at 90%, ×4 at 100%. */
export function curve(rateAtTarget: number, err: number): number {
  const c = IRM.curveSteepness;
  const coeff = err < 0 ? 1 - 1 / c : c - 1;
  return (coeff * err + 1) * rateAtTarget;
}

function adapt(rateAtTarget: number, linearAdaptation: number): number {
  return Math.min(Math.max(rateAtTarget * Math.exp(linearAdaptation), IRM.minRateAtTarget), IRM.maxRateAtTarget);
}

/**
 * What the IRM computes at the market's next interaction, `elapsed` seconds after its last one at error `err`:
 * the rate at target it moves to (it drifts at 50/year × err), and the average borrow rate over the gap (what
 * borrowRateView returns, and what interest accrues at). `stored` is IRM.rateAtTarget(id); 0 before any interaction.
 */
export function irmRates(stored: number, err: number, elapsed: number): { rateAtTarget: number; avgRate: number } {
  if (stored === 0) return { rateAtTarget: IRM.initialRateAtTarget, avgRate: curve(IRM.initialRateAtTarget, err) };
  const linear = IRM.adjustmentSpeed * err * elapsed;
  const end = adapt(stored, linear);
  const mid = adapt(stored, linear / 2);
  return { rateAtTarget: end, avgRate: curve((stored + end + 2 * mid) / 4, err) };
}

/** The utilization at which the curve gives `rate` for this rate at target (within [0, 1]). */
export function utilizationFor(rateAtTarget: number, rate: number): number {
  const t = IRM.targetUtilization;
  const ratio = rate / rateAtTarget;
  if (ratio >= 1) return t + (1 - t) * Math.min((ratio - 1) / (IRM.curveSteepness - 1), 1);
  return t + t * Math.max((ratio - 1) / (1 - 1 / IRM.curveSteepness), -1);
}

export interface RateInput {
  /** Target borrow APY (decimal). */
  targetApy: number;
  /** The IRM's rate at target now (per second, see irmRates). */
  rateAtTarget: number;
  /** Market totals with interest accrued to now, USDG raw units. */
  supply: bigint;
  borrow: bigint;
  /** The keeper's debt in this market. */
  keeperDebt: bigint;
  /** How much more the keeper may borrow before its own LTV cap. */
  keeperCapacity: bigint;
  /** The keeper's USDG balance, to repay with. */
  keeperUsdg: bigint;
  /** RATE_RAMP_UTILIZATION; null/absent = no ramp. */
  rampUtilization?: number | null;
}

export interface RateDecision {
  action: RateAction;
  /** USDG raw units; 0 when holding. */
  amount: bigint;
  reason: string;
  utilization: number;
  /** Where the keeper wants utilization: the borrow APY equals the target there, within the utilization cap. */
  targetUtilization: number;
  borrowApy: number;
  /** Borrow APY right after the move. */
  expectedApy: number;
}

const ratio = (a: bigint, b: bigint) => (b === 0n ? 0 : Number((a * 10n ** 18n) / b) / 1e18);
const min = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

/**
 * The keeper's move for one market. It aims utilization where the IRM's curve gives the target rate *now*:
 * above 90% while the rate at target is under the target (so the rate at target climbs), at 90% once it matches,
 * below 90% while it is over (so it decays). Users see the target APY as soon as the move lands; utilization then glides
 * back to 90% as the IRM adapts. Moves are capped per run, by the utilization cap, by the keeper's own LTV cap and debt,
 * and skipped within the tolerance band, so the keeper only trades when users or time have moved the rate.
 * With a ramp, utilization is held at least at the ramp level while the rate at target is well under its goal: the IRM
 * converges faster, but borrowers pay more than the target until it does.
 */
export function decideRateMove(input: RateInput, limits: RateLimits = RATE_LIMITS): RateDecision {
  const { supply, borrow } = input;
  const utilization = ratio(borrow, supply);
  const apyAt = (b: bigint) => rateToApy(curve(input.rateAtTarget, irmError(ratio(b, supply))));
  const borrowApy = apyAt(borrow);
  const goal = apyToRate(input.targetApy);
  const ramp = input.rampUtilization ?? null;
  const ramping = ramp !== null && input.rateAtTarget < goal * (1 - limits.rampBand);
  const onCurve = utilizationFor(input.rateAtTarget, goal);
  const targetUtilization = Math.min(ramping ? Math.max(onCurve, ramp) : onCurve, limits.maxUtilization);
  const hold = (reason: string): RateDecision => ({
    action: 'hold',
    amount: 0n,
    reason,
    utilization,
    targetUtilization,
    borrowApy,
    expectedApy: borrowApy,
  });

  if (supply === 0n) return hold('market has no supply');
  const overCap = utilization > limits.maxUtilization;
  const rampReason = `ramping at ${pct(targetUtilization)} until the rate at target reaches ${pct(input.targetApy)}`;
  if (ramping && !overCap && Math.abs(utilization - targetUtilization) <= limits.rampTolerance) return hold(rampReason);
  if (!ramping && !overCap && Math.abs(borrowApy - input.targetApy) <= limits.tolerance) return hold('on target');

  const scale = 1_000_000_000n;
  const desired = (supply * BigInt(Math.floor(targetUtilization * Number(scale)))) / scale;
  const step = (supply * BigInt(Math.round(limits.maxStep * Number(scale)))) / scale;
  const dust = (supply * BigInt(Math.round(limits.minMove * Number(scale)))) / scale;

  const atCap = targetUtilization >= limits.maxUtilization;
  const capped = `below target, at the ${pct(limits.maxUtilization)} utilization cap`;

  if (desired > borrow) {
    const amount = min(desired - borrow, step, input.keeperCapacity);
    if (amount <= dust) {
      if (input.keeperCapacity <= dust) return hold('below target, but the keeper has no borrow capacity (run SetupRateKeeper)');
      return hold(atCap ? capped : 'move too small');
    }
    const reason = ramping ? rampReason : `below target (${pct(borrowApy)} < ${pct(input.targetApy)})`;
    return { action: 'borrow', amount, reason, utilization, targetUtilization, borrowApy, expectedApy: apyAt(borrow + amount) };
  }
  if (desired === borrow) return hold(atCap ? capped : 'move too small');

  const amount = min(borrow - desired, step, input.keeperDebt, input.keeperUsdg);
  if (amount <= dust) {
    if (input.keeperDebt <= dust) return hold('above target, but the keeper has no debt left to repay');
    if (input.keeperUsdg <= dust) return hold('above target, but the keeper has no USDG to repay with');
    return hold('move too small');
  }
  const reason = overCap
    ? `over the ${pct(limits.maxUtilization)} utilization cap`
    : ramping
      ? rampReason
      : `above target (${pct(borrowApy)} > ${pct(input.targetApy)})`;
  return { action: 'repay', amount, reason, utilization, targetUtilization, borrowApy, expectedApy: apyAt(borrow - amount) };
}
