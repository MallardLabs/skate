/**
 * Gentle trims: where they start, and the slice PreLiquidation allows at a given LTV.
 */
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { poolKeyFor, type SkateMarket } from "../src/deployments";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import { planTrim, trimPriceUsd } from "../src/trims";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770000000000000000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const trims = {
  address: ZERO,
  preLltv: 740000000000000000n,
  preLCF1: 50000000000000000n,
  preLCF2: 200000000000000000n,
  preLIF1: 1010000000000000000n,
  preLIF2: 1020000000000000000n,
};
const snapAt = (usd: number) =>
  ({
    market,
    oraclePrice: usdToOraclePrice(market, usd),
    trims,
    // Borrow shares worth exactly 1e-6 USDG each.
    state: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 10n ** 12n, totalBorrowShares: 10n ** 18n, lastUpdate: 0n, fee: 0n },
  }) as unknown as MarketSnapshot;

// 30 NVDA against 4,000 USDG: 3x at $200.
const position = { collateral: 30n * 10n ** 18n, debt: 4_000n * 10n ** 6n, borrowShares: 4_000n * 10n ** 12n };

describe("gentle trims", () => {
  it("start where LTV reaches the trim line, a little above liquidation", () => {
    const at = trimPriceUsd(market, position, trims)!;
    expect(at).toBeCloseTo(4_000 / (30 * 0.74), 6); // $180.18
    expect(at).toBeGreaterThan(4_000 / (30 * 0.77)); // liquidation at $173.16
  });

  it("aren't possible before the line or past liquidation", () => {
    expect(planTrim(snapAt(200), position)).toBeNull(); // LTV 66.7%
    expect(planTrim(snapAt(170), position)).toBeNull(); // LTV 78.4%: Morpho's liquidation applies
  });

  it("take a small slice for a small fee inside the band", () => {
    const t = planTrim(snapAt(178), position)!; // LTV 74.9%
    expect(t).not.toBeNull();
    // At 74.9% the close factor is ~9.5% of the debt and the fee ~1.3%.
    expect(Number(t.repaidAssets) / 1e6).toBeGreaterThan(300);
    expect(Number(t.repaidAssets) / 1e6).toBeLessThan(400);
    const feePct = Number(t.fee) / Number(t.repaidAssets);
    expect(feePct).toBeGreaterThan(0.01);
    expect(feePct).toBeLessThan(0.02);
  });
});
