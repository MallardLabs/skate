export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** One settled funding payment. */
export interface FundingPoint {
  /** Settlement time, unix ms. */
  time: number;
  /** Decimal rate paid for that settlement period (not annualized). Positive = longs pay shorts. */
  rate: number;
}

/** Annualize a per-settlement decimal rate: periods per year = 24 / intervalHours × 365. */
export function annualize(ratePerSettlement: number, intervalHours: number): number {
  return ratePerSettlement * (24 / intervalHours) * 365;
}

export interface WindowApr {
  apr: number | null;
  /** Days of history actually covered (less than the window for newly listed markets). */
  coveredDays: number;
}

/**
 * Time-weighted APR over the trailing window: total funding paid in (now − days, now] × 365 / days.
 *
 * Summing settlements (instead of averaging rows) makes venues with different and changing intervals comparable,
 * and naturally weights off-hours/weekend periods by how long they actually last.
 * If history starts inside the window, the divisor is the span actually covered; each settlement pays for the
 * interval that precedes it, so coverage starts one interval before the earliest settlement and ends at the latest
 * one, as the interval running now isn't paid yet (2026-10-29 D-04). When the latest is more than an interval old
 * (the venue stopped settling), coverage runs to one interval ago.
 */
export function windowApr(points: readonly FundingPoint[], nowMs: number, days: number, intervalHours: number): WindowApr {
  const windowMs = days * DAY_MS;
  const start = nowMs - windowMs;
  let sum = 0;
  let earliest = Infinity;
  let latest = -Infinity;
  let count = 0;
  for (const p of points) {
    if (p.time <= start || p.time > nowMs) continue;
    sum += p.rate;
    count++;
    if (p.time < earliest) earliest = p.time;
    if (p.time > latest) latest = p.time;
  }
  if (count === 0) return { apr: null, coveredDays: 0 };
  const interval = intervalHours * HOUR_MS;
  const coveredMs = Math.min(windowMs, Math.max(latest, nowMs - interval) - (earliest - interval));
  const coveredDays = coveredMs / DAY_MS;
  return { apr: (sum * 365) / coveredDays, coveredDays };
}

/**
 * A settlement interval a venue reports, if it is one: whole hours from 1 to 24, as inferIntervalHours infers them;
 * otherwise `fallback`. A 0, a negative or a fractional answer would annualize to Infinity, flip a rate's sign or step
 * the next settlement wrong (2026-10-29 D-23).
 */
export function validIntervalHours(hours: number | null | undefined, fallback: number): number {
  return typeof hours === 'number' && Number.isInteger(hours) && hours >= 1 && hours <= 24 ? hours : fallback;
}

/**
 * Settlement interval from the spacing of the two most recent settlements, rounded to whole hours
 * (Binance stamps settlements a few ms late). Falls back when there's too little data or the gap is implausible.
 */
export function inferIntervalHours(points: readonly FundingPoint[], fallback: number): number {
  if (points.length < 2) return fallback;
  const times = points.map((p) => p.time).sort((a, b) => b - a);
  const hours = Math.round((times[0]! - times[1]!) / HOUR_MS);
  return hours >= 1 && hours <= 24 ? hours : fallback;
}

/** Next top of the hour (for venues that settle hourly). */
export function nextHour(nowMs: number): number {
  return Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
}
