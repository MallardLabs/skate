import { SECONDS_PER_YEAR, type FundingForecast, type VenueFunding } from "@skate/sdk";
import { describe, expect, it } from "vitest";
import type { RateInputs } from "../../lib/compare";
import { costCompare, fmtVenueFunding, fundingNote, holdCost } from "./lib";

/** 3× NVDA as in the docs' worked example: 6.11% borrow APR, a 5 bps pool and skate9's 10 bps fee. */
const snap: RateInputs = {
  borrowRatePerSecond: BigInt(Math.round((0.0611 * 1e18) / Number(SECONDS_PER_YEAR))),
  borrowApy: 0.063,
  swapFeeBps: 5,
  tradeFeeBps: 10,
};

const forecast = (h365: number, h7 = h365): FundingForecast => ({
  asOf: 0,
  model: "test",
  horizons: { 7: { expected: h7, range: [h7 - 0.01, h7 + 0.01] }, 365: { expected: h365, range: [h365 - 0.028, h365 + 0.035] } },
});

const venue = (v: VenueFunding["venue"], apr30d: number, fc?: FundingForecast): VenueFunding => ({
  venue: v,
  asset: "NVDA",
  symbol: "NVDA",
  marketUrl: "",
  currentApr: apr30d,
  apr7d: apr30d,
  apr30d,
  intervalHours: 1,
  nextFundingTime: null,
  markPrice: null,
  ...(fc ? { forecast: fc } : {}),
});

describe("costCompare with forecasts", () => {
  it("quotes a year's hold at each venue's expected funding for the year", () => {
    // Trailing, Hyperliquid is the cheapest (5.78%); its forecast for the year is 7.9%, so Bitget's 6.9% average wins.
    const rows = [venue("hyperliquid", 0.0578, forecast(0.079)), venue("lighter", 0.085, forecast(0.086)), venue("bitget", 0.069)];
    const cmp = costCompare(snap, rows, 3)!;
    expect(cmp.venues.map((v) => [v.venue, v.rate, v.source])).toEqual([
      ["bitget", 0.069, "30d"],
      ["hyperliquid", 0.079, "forecast"],
      ["lighter", 0.086, "forecast"],
    ]);
    expect(cmp.venues[1]!.range).toEqual([0.079 - 0.028, 0.079 + 0.035]);
    // save = 1 − loopPct / perpMin: (6.11% × 2 + 6 × 15 bps) against (6.9% × 3 + 6 × 6 bps).
    expect(cmp.loopPct).toBeCloseTo(0.1312, 4);
    expect(cmp.perpMin).toBeCloseTo(0.2106, 4);
    expect(cmp.save).toBeCloseTo(1 - 0.1312 / 0.2106, 3);
  });

  it("takes the trailing 30-day average without forecasts, as before", () => {
    const cmp = costCompare(snap, [venue("hyperliquid", 0.0578)], 3)!;
    expect(cmp.venues[0]).toMatchObject({ rate: 0.0578, range: null, source: "30d" });
    expect(cmp.save).toBeCloseTo(0.255, 3);
  });

  it("uses each hold's own horizon", () => {
    const rows = [venue("hyperliquid", 0.0578, forecast(0.079, 0.06))];
    const year = costCompare(snap, rows, 3)!;
    const week = costCompare(snap, rows, 3, 7)!;
    expect(week.venues[0]!.rate).toBe(0.06);
    // A week's cost: a week of funding at the 7-day forecast plus the fees paid once, not the year's rate scaled down.
    expect(holdCost(week, 7, 1_000).venues[0]!.usd).toBeCloseTo(1_000 * (0.06 * 3 * (7 / 365) + (2 * 3 * 4.5) / 10_000), 6);
    expect(holdCost(year, 7, 1_000).venues[0]!.usd).toBeGreaterThan(holdCost(week, 7, 1_000).venues[0]!.usd);
  });

  it("quotes a venue's trailing average when its forecast puts the cost at or below zero, so the comparison stays", () => {
    // Binance's floor less a dividend: -0.5% a year expected, against 6.3% over the last 30 days.
    const rows = [venue("binance", 0.063, forecast(-0.005)), venue("hyperliquid", 0.0578, forecast(0.0547))];
    const cmp = costCompare(snap, rows, 3);
    expect(cmp).not.toBeNull();
    expect(cmp!.venues.map((v) => [v.venue, v.rate, v.source])).toEqual([
      ["hyperliquid", 0.0547, "forecast"],
      ["binance", 0.063, "30d"],
    ]);
    expect(cmp!.save).toBeCloseTo(1 - 0.1312 / (0.0547 * 3 + 0.0027), 3);
    // Only when the trailing average is no better does the comparison step aside, as before.
    const paying = { ...venue("binance", -0.02, forecast(-0.005)), apr7d: -0.02 };
    expect(costCompare(snap, [paying], 3)).toBeNull();
  });

  it("prices a venue whose history failed to load from its forecast alone", () => {
    const blind = { ...venue("arcus", 0, forecast(0.15)), currentApr: null, apr7d: null, apr30d: null };
    expect(costCompare(snap, [blind], 3)!.venues[0]).toMatchObject({ venue: "arcus", rate: 0.15, source: "forecast" });
  });
});

describe("cost list copy", () => {
  it("shows a forecast with its range, and a trailing average as such", () => {
    expect(fmtVenueFunding({ rate: 0.079, range: [0.051, 0.114], source: "forecast" })).toBe("7.9% (5.1–11.4%)");
    expect(fmtVenueFunding({ rate: 0.0578, range: null, source: "30d" })).toBe("5.8% 30d avg");
    expect(fmtVenueFunding({ rate: 0.061, range: null, source: "7d" })).toBe("6.1% 7d avg");
    expect(fmtVenueFunding({ rate: 0.012, range: [-0.004, 0.032], source: "forecast" })).toBe("1.2% (−0.4% to 3.2%)");
    expect(fmtVenueFunding({ rate: -0.0046, range: [-0.077, 0.049], source: "forecast" })).toBe("−0.5% (−7.7% to 4.9%)");
  });

  it("says what the rates are, in one short line", () => {
    const f = { name: "Hyperliquid", source: "forecast", rough: false } as const;
    const t30 = { name: "Bitget", source: "30d", rough: false } as const;
    expect(fundingNote([f, f], "1y")).toBe("Expected funding over 1y, 80% range.");
    expect(fundingNote([f, t30], "1y")).toBe("Expected funding over 1y, 80% range. Others: 30-day average.");
    expect(fundingNote([t30, t30], "1y")).toBe("30-day average funding.");
    expect(fundingNote([f, { ...t30, source: "7d" }], "7d")).toBe("Expected funding over 7d, 80% range. Others: 7-day average.");
  });

  it("calls a range rough where it borrows other assets' errors", () => {
    const hl = { name: "Hyperliquid", source: "forecast", rough: true } as const;
    const li = { name: "Lighter", source: "forecast", rough: true } as const;
    const ar = { name: "Arcus", source: "forecast", rough: false } as const;
    expect(fundingNote([hl, li], "1y")).toBe("Expected funding over 1y. Range is rough.");
    expect(fundingNote([ar, hl, li], "1y")).toBe("Expected funding over 1y, 80% range. Rough for Hyperliquid, Lighter.");
    expect(fundingNote([hl, { name: "Bitget", source: "30d", rough: false }], "1y")).toBe(
      "Expected funding over 1y. Range is rough. Others: 30-day average.",
    );
    // Never "80%" for a range that is all rough.
    expect(fundingNote([hl, li], "90d")).not.toMatch(/80%/);
  });

  it("never uses a middle dot", () => {
    const lines = [
      fmtVenueFunding({ rate: 0.079, range: [0.051, 0.114], source: "forecast" }),
      fundingNote([{ name: "Arcus", source: "forecast", rough: false }, { name: "Lighter", source: "forecast", rough: true }], "1y"),
    ];
    for (const l of lines) expect(l).not.toContain("·");
  });
});
