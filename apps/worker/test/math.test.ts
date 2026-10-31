import { describe, expect, it } from 'vitest';
import { rollForward } from '../src/funding';
import { annualize, DAY_MS, HOUR_MS, inferIntervalHours, nextHour, validIntervalHours, windowApr, type FundingPoint } from '../src/funding/math';

const NOW = Date.UTC(2026, 9, 5, 6, 30); // 2026-10-05 06:30 UTC

/** Settlements every `intervalH` hours ending at the last top-of-hour before NOW. */
function series(days: number, intervalH: number, rate: (i: number) => number): FundingPoint[] {
  const last = Math.floor(NOW / HOUR_MS) * HOUR_MS;
  const n = Math.round((days * 24) / intervalH);
  return Array.from({ length: n }, (_, i) => ({ time: last - i * intervalH * HOUR_MS, rate: rate(i) }));
}

describe('annualize', () => {
  it('scales a per-settlement rate by settlements per year', () => {
    expect(annualize(0.0001, 8)).toBeCloseTo(0.1095, 10); // 0.01%/8h ≈ 10.95%
    expect(annualize(0.0000125, 1)).toBeCloseTo(0.1095, 10); // Hyperliquid main-dex baseline
    expect(annualize(-0.00005, 4)).toBeCloseTo(-0.1095, 10);
  });
});

describe('windowApr', () => {
  it('matches the per-period rate for a constant hourly series', () => {
    const pts = series(30, 1, () => 0.00001);
    expect(windowApr(pts, NOW, 7, 1).apr).toBeCloseTo(0.0876, 8);
    expect(windowApr(pts, NOW, 30, 1).apr).toBeCloseTo(0.0876, 8);
  });

  it('matches the per-period rate for a constant 8h series', () => {
    const pts = series(30, 8, () => 0.0001);
    expect(windowApr(pts, NOW, 7, 8).apr).toBeCloseTo(annualize(0.0001, 8), 8);
    expect(windowApr(pts, NOW, 30, 8).apr).toBeCloseTo(annualize(0.0001, 8), 8);
  });

  it('is total funding × 365 / days, ignoring rows outside the window', () => {
    // Last 7d pay 0.0002 per 8h; older rows pay 0.001 and must not leak into the 7d figure.
    const pts = series(30, 8, (i) => (i < 21 ? 0.0002 : 0.001));
    expect(windowApr(pts, NOW, 7, 8).apr).toBeCloseTo((21 * 0.0002 * 365) / 7, 10);
    const sum30 = 21 * 0.0002 + 69 * 0.001;
    expect(windowApr(pts, NOW, 30, 8).apr).toBeCloseTo((sum30 * 365) / 30, 10);
    // Future-dated rows are ignored too.
    expect(windowApr([...pts, { time: NOW + HOUR_MS, rate: 1 }], NOW, 7, 8).apr).toBeCloseTo((21 * 0.0002 * 365) / 7, 10);
  });

  it('weights by time, not rows, when the interval changes mid-window', () => {
    // 3.5 days of hourly 0.00001 + 3.5 days of 8h 0.00008: same funding per hour throughout.
    const last = Math.floor(NOW / HOUR_MS) * HOUR_MS;
    const hourly = Array.from({ length: 84 }, (_, i) => ({ time: last - i * HOUR_MS, rate: 0.00001 }));
    const eightH = Array.from({ length: 11 }, (_, i) => ({ time: last - 84 * HOUR_MS - i * 8 * HOUR_MS, rate: 0.00008 }));
    const r = windowApr([...hourly, ...eightH], NOW, 7, 8);
    // A row mean would give ~(84×1e-5 + 11×8e-5)/95 per row: meaningless across intervals.
    expect(r.apr).toBeCloseTo(((84 * 0.00001 + 11 * 0.00008) * 365) / 7, 10);
  });

  it('annualizes over covered days for a newly listed market', () => {
    const pts = series(10, 8, () => 0.0001); // only 10 days of history
    const r = windowApr(pts, NOW, 30, 8);
    expect(r.coveredDays).toBeGreaterThan(9.9);
    expect(r.coveredDays).toBeLessThan(10.1);
    expect(r.apr).toBeCloseTo(annualize(0.0001, 8), 2);
  });

  it('returns null without data', () => {
    expect(windowApr([], NOW, 7, 1)).toEqual({ apr: null, coveredDays: 0 });
    expect(windowApr([{ time: NOW - 8 * DAY_MS, rate: 0.1 }], NOW, 7, 1).apr).toBeNull();
  });
});

describe('interval helpers', () => {
  it('infers the interval from the latest spacing, tolerating ms jitter', () => {
    expect(inferIntervalHours([{ time: 1788595200001, rate: 0 }, { time: 1788624000001 + 1, rate: 0 }], 4)).toBe(8);
    expect(inferIntervalHours([{ time: 0, rate: 0 }], 4)).toBe(4);
    expect(inferIntervalHours([{ time: 0, rate: 0 }, { time: 7 * DAY_MS, rate: 0 }], 4)).toBe(4);
  });

  it('nextHour rounds up to the next top of the hour', () => {
    expect(nextHour(Date.UTC(2026, 9, 5, 6, 30))).toBe(Date.UTC(2026, 9, 5, 7));
    expect(nextHour(Date.UTC(2026, 9, 5, 7))).toBe(Date.UTC(2026, 9, 5, 8));
  });

  it('rollForward steps a stale nextFundingTime past now', () => {
    const t = Date.UTC(2026, 9, 5, 8);
    expect(rollForward(t, 8, t - 1)).toBe(t);
    expect(rollForward(t, 8, t)).toBe(t + 8 * HOUR_MS);
    expect(rollForward(t, 1, t + 2.5 * HOUR_MS)).toBe(t + 3 * HOUR_MS);
    expect(rollForward(null, 1, t)).toBeNull();
  });
});

describe('windowApr on a short history (2026-10-29 D-04)', () => {
  it("covers what the settlements paid for, not the interval running now", () => {
    // Six settlements 8 h apart, the latest 4 h ago: they paid for 48 h, not the 52 h to now.
    const latest = NOW - 4 * HOUR_MS;
    const pts = Array.from({ length: 6 }, (_, i) => ({ time: latest - i * 8 * HOUR_MS, rate: 0.0001 }));
    const r = windowApr(pts, NOW, 7, 8);
    expect(r.coveredDays).toBeCloseTo(2, 10);
    expect(r.apr).toBeCloseTo(annualize(0.0001, 8), 10);
  });
});

describe('validIntervalHours (2026-10-29 D-23)', () => {
  it('takes whole hours from 1 to 24, and the fallback for anything else', () => {
    expect([4, 1, 24].map((h) => validIntervalHours(h, 8))).toEqual([4, 1, 24]);
    expect([0, -4, 2.5, 25, NaN, null, undefined].map((h) => validIntervalHours(h, 8))).toEqual([8, 8, 8, 8, 8, 8, 8]);
  });
});
