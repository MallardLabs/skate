import { perpCost, type VenueFunding } from "@skate/sdk";
import { describe, expect, it } from "vitest";
import { compareVenues, defaultFees, loopCostWithFee } from "./compare";

const venue = (apr: number): VenueFunding => ({
  venue: "hyperliquid",
  asset: "MSTR",
  symbol: "MSTR",
  marketUrl: "https://example.com",
  currentApr: apr,
  apr7d: apr,
  apr30d: apr,
  intervalHours: 1,
  nextFundingTime: null,
  markPrice: null,
});

describe("loop against perp", () => {
  // D-03 (2026-10-29 final audit): the pool's fee was charged on the borrowed part and skate9's fee on the whole
  // position. Opened from a USDG deposit, the open buys the whole position and a close sells it all, so both are on
  // the notional each way.
  it("charges the pool's fee and skate9's fee on the same base", () => {
    // MSTR's 30 bps pool, 10 bps fee, 3x on $10,000: $30,000 each way.
    const c = loopCostWithFee({ equityUsd: 10_000, leverage: 3, holdDays: 0, borrowApr: 0, swapCostBps: 30, tradeFeeBps: 10 });
    expect(c.trading).toBeCloseTo(2 * 30_000 * (30 / 10_000) + 2 * 30_000 * (10 / 10_000), 9); // $180 + $60
  });

  it("breaks even where the loop's costs, skate9's fee included, meet the perp's", () => {
    const i = { equityUsd: 10_000, leverage: 3, holdDays: 30, borrowApr: 0.08, swapCostBps: 30, tradeFeeBps: 10, fees: defaultFees() };
    const { loop, venues } = compareVenues([venue(0.2)], i);
    const v = venues[0]!;
    const perpAt = (holdDays: number) =>
      perpCost({ equityUsd: 10_000, leverage: 3, holdDays, fundingApr: 0.2, takerFeeBps: i.fees.hyperliquid });
    expect(v.savings).toBeCloseTo(perpAt(30).total - loop.total, 9);
    const days = v.breakEvenDays!;
    expect(days).toBeGreaterThan(0);
    expect(loopCostWithFee({ ...i, holdDays: days }).total).toBeCloseTo(perpAt(days).total, 6);
  });
});
