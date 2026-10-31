import { describe, expect, it } from "vitest";
import { breakEvenDays, breakEvenFundingApr, loopCost, perpCost, representativeFunding, type VenueFunding } from "../src/compare";
import { accrue, maxLeverage, rateToApr, toAssetsUp, toSharesDown, wTaylorCompounded, WAD } from "../src/math";
import { leverageLimits } from "../src/plan";

describe("compare", () => {
  it("matches the worked example: 3x NVDA, 6.47% borrow vs 10.95% funding on $1,000", () => {
    const loop = loopCost({ equityUsd: 1000, leverage: 3, holdDays: 365, borrowApr: 0.0647, swapCostBps: 0 });
    const perp = perpCost({ equityUsd: 1000, leverage: 3, holdDays: 365, fundingApr: 0.1095, takerFeeBps: 0 });
    // $2,000 owed for a year at 6.47%, compounding as Morpho's debt does.
    expect(loop.carry).toBeCloseTo(133.68, 2);
    expect(perp.carry).toBeCloseTo(328.5, 1);
    expect(breakEvenFundingApr(0.0647, 3)).toBeCloseTo(0.04313, 4);
  });

  // D-15 (2026-10-29 final audit): Morpho debt compounds, so the loop's interest is borrowed × expm1(APR × t). The perp's
  // funding is paid as it goes on a fixed notional, so it stays simple.
  it("compounds the loop's interest and keeps the perp's funding simple", () => {
    const loop = loopCost({ equityUsd: 1000, leverage: 3, holdDays: 365, borrowApr: 0.08, swapCostBps: 0 });
    const perp = perpCost({ equityUsd: 1000, leverage: 3, holdDays: 365, fundingApr: 0.08, takerFeeBps: 0 });
    expect(loop.carry).toBeCloseTo(2000 * Math.expm1(0.08), 9); // $166.57, not $160
    expect(perp.carry).toBeCloseTo(240, 9);
    // Over a hold the break-even funding rate covers the compounding too; with no hold it's the plain ratio.
    expect(breakEvenFundingApr(0.08, 3, 365)).toBeCloseTo((Math.expm1(0.08) * 2) / 3, 12);
    expect(breakEvenFundingApr(0.08, 3)).toBeCloseTo((0.08 * 2) / 3, 12);
  });

  // D-03 (2026-10-29 final audit): opened from a USDG deposit, a loop buys the whole position (deposit and borrow) and
  // a close sells it all, so the pool's fee is on the notional each way, like skate9's fee and a perp's taker fee.
  it("charges trading costs on the notional each way for loops and perps alike", () => {
    const loop = loopCost({ equityUsd: 1000, leverage: 3, holdDays: 0, borrowApr: 0, swapCostBps: 10 });
    const perp = perpCost({ equityUsd: 1000, leverage: 3, holdDays: 0, fundingApr: 0, takerFeeBps: 5 });
    expect(loop.trading).toBeCloseTo(6, 6); // 2 sides × $3,000 × 10 bps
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

  it("finds the holding period after which the loop wins", () => {
    const days = breakEvenDays(
      { equityUsd: 1000, leverage: 3, borrowApr: 0.05, swapCostBps: 30 },
      { equityUsd: 1000, leverage: 3, fundingApr: 0.1, takerFeeBps: 0 },
    );
    // Loop pays $18 more up front (30 bps of $3,000 each way) and saves about (300 − 100)/365 ≈ $0.548/day, a hair
    // less as its interest compounds.
    expect(days).toBeCloseTo(32.887, 3);
  });

  it("puts the break-even where the loop's total and the perp's meet", () => {
    const loop = { equityUsd: 1000, leverage: 4, borrowApr: 0.12, swapCostBps: 30 };
    const perp = { equityUsd: 1000, leverage: 4, fundingApr: 0.15, takerFeeBps: 4.5 };
    const days = breakEvenDays(loop, perp)!;
    expect(days).toBeGreaterThan(0);
    expect(loopCost({ ...loop, holdDays: days }).total).toBeCloseTo(perpCost({ ...perp, holdDays: days }).total, 6);
    // Up front the loop costs more; past the break-even it's cheaper.
    expect(loopCost({ ...loop, holdDays: days / 2 }).total).toBeGreaterThan(perpCost({ ...perp, holdDays: days / 2 }).total);
    expect(loopCost({ ...loop, holdDays: days * 2 }).total).toBeLessThan(perpCost({ ...perp, holdDays: days * 2 }).total);
    // Cheaper up front and per day: from the start.
    expect(breakEvenDays({ ...loop, swapCostBps: 0 }, perp)).toBe(0);
    // The saving per day never covers the gap before compounding eats it.
    expect(breakEvenDays({ ...loop, swapCostBps: 30_000 }, perp)).toBeNull();
    expect(
      breakEvenDays(
        { equityUsd: 1000, leverage: 3, borrowApr: 0, swapCostBps: 30 },
        { equityUsd: 1000, leverage: 3, fundingApr: 0.1, takerFeeBps: 0 },
      ),
    ).toBeCloseTo(18 / (300 / 365), 9);
  });

  it("finds nothing when the perp is never dearer", () => {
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
