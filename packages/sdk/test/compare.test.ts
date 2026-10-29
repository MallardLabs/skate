import { describe, expect, it } from "vitest";
import {
  breakEvenDays,
  breakEvenFundingApr,
  forecastHorizon,
  fundingFor,
  loopCost,
  perpCost,
  representativeFunding,
  type FundingForecast,
  type VenueFunding,
} from "../src/compare";
import { accrue, maxLeverage, rateToApr, toAssetsUp, toSharesDown, wTaylorCompounded, WAD } from "../src/math";
import { leverageLimits } from "../src/plan";

describe("compare", () => {
  it("matches the worked example: 3x NVDA, 6.47% borrow vs 10.95% funding on $1,000", () => {
    const loop = loopCost({ equityUsd: 1000, leverage: 3, holdDays: 365, borrowApr: 0.0647, swapCostBps: 0 });
    const perp = perpCost({ equityUsd: 1000, leverage: 3, holdDays: 365, fundingApr: 0.1095, takerFeeBps: 0 });
    expect(loop.carry).toBeCloseTo(129.4, 1);
    expect(perp.carry).toBeCloseTo(328.5, 1);
    expect(breakEvenFundingApr(0.0647, 3)).toBeCloseTo(0.04313, 4);
  });

  it("charges trading costs on the borrowed amount for loops and on the notional for perps", () => {
    const loop = loopCost({ equityUsd: 1000, leverage: 3, holdDays: 0, borrowApr: 0, swapCostBps: 10 });
    const perp = perpCost({ equityUsd: 1000, leverage: 3, holdDays: 0, fundingApr: 0, takerFeeBps: 5 });
    expect(loop.trading).toBeCloseTo(4, 6); // 2 sides × $2,000 × 10 bps
    expect(perp.trading).toBeCloseTo(3, 6); // 2 sides × $3,000 × 5 bps
  });

  it("uses a venue's live rate only for short holds", () => {
    const venue = (currentApr: number | null, apr7d: number | null, apr30d: number | null) =>
      ({ currentApr, apr7d, apr30d }) as VenueFunding;
    // History failed to load: only the live hourly rate.
    expect(representativeFunding(venue(0.04, null, null), 1)).toBe(0.04);
    expect(representativeFunding(venue(0.04, null, null), 7)).toBeNull();
    expect(representativeFunding(venue(0.04, null, null), 365)).toBeNull();
    // A week of history stands in for a month.
    expect(representativeFunding(venue(0.04, 0.06, null), 365)).toBe(0.06);
    expect(representativeFunding(venue(0.04, 0.06, 0.08), 7)).toBe(0.06);
    expect(representativeFunding(venue(0.04, 0.06, 0.08), 365)).toBe(0.08);
  });

  it("maps a hold to the shortest forecast horizon at or above it", () => {
    expect([3, 7, 8, 30, 31, 90, 120, 180, 181, 365, 1000].map(forecastHorizon)).toEqual([7, 7, 30, 30, 90, 90, 180, 180, 365, 365, 365]);
  });

  describe("forecasts", () => {
    const forecast = (horizons: FundingForecast["horizons"]): FundingForecast => ({ asOf: 0, model: "test", horizons });
    const venue = (fc: FundingForecast | undefined, apr7d: number | null = 0.06, apr30d: number | null = 0.08) =>
      ({ currentApr: 0.04, apr7d, apr30d, forecast: fc }) as VenueFunding;
    const fc = forecast({
      7: { expected: 0.061, range: [0.055, 0.071] },
      30: { expected: 0.07, range: [0.06, 0.082] },
      90: { expected: 0.074, range: [0.058, 0.093] },
      365: { expected: 0.079, range: [0.051, 0.114] },
    });

    it("uses the expected rate for the hold's own horizon, with its range", () => {
      expect(fundingFor(venue(fc), 7)).toEqual({ rate: 0.061, range: [0.055, 0.071], rough: false, source: "forecast" });
      expect(fundingFor(venue(fc), 30)?.rate).toBe(0.07);
      expect(fundingFor(venue(fc), 60)?.rate).toBe(0.074);
      expect(fundingFor(venue(fc), 365)).toEqual({ rate: 0.079, range: [0.051, 0.114], rough: false, source: "forecast" });
      expect(representativeFunding(venue(fc), 365)).toBe(0.079);
    });

    it("says when a range is rough", () => {
      const rough = forecast({ 365: { expected: 0.055, range: [-0.018, 0.109], rough: true } });
      expect(fundingFor(venue(rough), 365)?.rough).toBe(true);
      expect(fundingFor(venue(rough), 30)?.rough).toBe(false);
    });

    it("keeps the live rate for holds of two days or less", () => {
      expect(fundingFor(venue(fc), 1)).toEqual({ rate: 0.04, range: null, rough: false, source: "now" });
    });

    it("falls back to the trailing average when the horizon or the forecast is missing", () => {
      // No 180-day horizon in this forecast: a 120-day hold takes the 30-day average, not another horizon.
      expect(fundingFor(venue(fc), 120)).toEqual({ rate: 0.08, range: null, rough: false, source: "30d" });
      expect(fundingFor(venue(undefined), 365)).toEqual({ rate: 0.08, range: null, rough: false, source: "30d" });
      expect(fundingFor(venue(undefined), 7)).toEqual({ rate: 0.06, range: null, rough: false, source: "7d" });
      expect(fundingFor(venue(undefined, null, null), 365)).toBeNull();
      // A forecast stands in even when the venue's history failed to load.
      expect(fundingFor(venue(fc, null, null), 365)?.rate).toBe(0.079);
    });

    it("ignores a horizon whose expected rate isn't a number, and a malformed range", () => {
      const bad = forecast({
        30: { expected: Number.NaN, range: [0, 1] },
        365: { expected: 0.09, range: [0.12, 0.05] },
      });
      expect(fundingFor(venue(bad), 30)?.source).toBe("30d");
      expect(fundingFor(venue(bad), 365)).toEqual({ rate: 0.09, range: null, rough: false, source: "forecast" });
    });
  });

  it("finds the holding period after which the loop wins", () => {
    const days = breakEvenDays(
      { equityUsd: 1000, leverage: 3, borrowApr: 0.05, swapCostBps: 30 },
      { equityUsd: 1000, leverage: 3, fundingApr: 0.1, takerFeeBps: 0 },
    );
    // Loop pays $12 more up front and saves (300 − 100)/365 ≈ $0.548/day.
    expect(days).toBeCloseTo(21.9, 1);
    expect(
      breakEvenDays(
        { equityUsd: 1000, leverage: 3, borrowApr: 0.2, swapCostBps: 30 },
        { equityUsd: 1000, leverage: 3, fundingApr: 0.01, takerFeeBps: 0 },
      ),
    ).toBeNull();
  });
});

describe("morpho math", () => {
  it("compounds like Morpho's three-term Taylor expansion", () => {
    const ratePerSecond = (WAD * 5n) / 100n / (365n * 86400n); // 5% APR
    const year = wTaylorCompounded(ratePerSecond, 365n * 86400n);
    expect(Number(year) / 1e18).toBeCloseTo(Math.expm1(0.05), 4);
    expect(rateToApr(ratePerSecond)).toBeCloseTo(0.05, 6);
  });

  it("accrues interest into both borrow and supply totals", () => {
    const m = {
      totalSupplyAssets: 1_000_000n * 10n ** 6n,
      totalSupplyShares: 1_000_000n * 10n ** 12n,
      totalBorrowAssets: 900_000n * 10n ** 6n,
      totalBorrowShares: 900_000n * 10n ** 12n,
      lastUpdate: 0n,
      fee: 0n,
    };
    const rate = (WAD * 4n) / 100n / (365n * 86400n);
    const a = accrue(m, rate, 365n * 86400n);
    const interest = Number(a.totalBorrowAssets - m.totalBorrowAssets) / 1e6;
    expect(interest).toBeCloseTo(900_000 * Math.expm1(0.04), -1);
    expect(a.totalSupplyAssets - m.totalSupplyAssets).toBe(a.totalBorrowAssets - m.totalBorrowAssets);
  });

  it("round-trips shares conservatively", () => {
    const ta = 123_456_789n, ts = 123_456_789_000_000n;
    const shares = toSharesDown(1_000_000n, ta, ts);
    expect(toAssetsUp(shares, ta, ts)).toBeLessThanOrEqual(1_000_000n + 1n);
  });

  it("derives leverage limits from LLTV", () => {
    expect(maxLeverage(770000000000000000n)).toBeCloseTo(4.348, 3);
    expect(leverageLimits(860000000000000000n).recommendedMax).toBeCloseTo(5.263, 3);
  });
});
