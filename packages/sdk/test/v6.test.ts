/**
 * Fixes from the 2026-10-18 audit (audits/skate-2026-10-18/REMEDIATION-PLAN.md): chunk orders keep the equity cap the
 * one-trade path keeps (SDK-1), and the fee estimate charges the shares the account charges (MATH-2).
 */
import { describe, expect, it } from "vitest";
import { planChunks } from "../src/chunks";
import { poolKeyFor, type SkateMarket } from "../src/deployments";
import { BPS } from "../src/math";
import { planIncrease, planRepayClose } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import { oracleAmountOut, PriceDeviationError, type Quoter } from "../src/swap";

const USDG = "0x5000000000000000000000000000000000000005" as const;
const SYRUP = "0x9000000000000000000000000000000000000009" as const;
const ZERO = "0x0000000000000000000000000000000000000000" as const;
const NOW = 1_790_000_000n;
const PRICE = 1.0145;

const market: SkateMarket = {
  symbol: "syrupUSDG",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: SYRUP, oracle: ZERO, irm: ZERO, lltv: 915000000000000000n },
  collateral: { address: SYRUP, symbol: "syrupUSDG", decimals: 6, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(SYRUP, USDG, 800, 5, ZERO),
  vault: false,
};
const oraclePrice = usdToOraclePrice(market, PRICE);
const snap = {
  market,
  timestamp: NOW,
  state: {
    totalSupplyAssets: 100_000_000n * 10n ** 6n,
    totalSupplyShares: 100_000_000n * 10n ** 12n,
    totalBorrowAssets: 50_000_000n * 10n ** 6n,
    totalBorrowShares: 50_000_000n * 10n ** 12n,
    lastUpdate: NOW,
    fee: 0n,
  },
  oraclePrice,
  priceUpdatedAt: Number(NOW),
  priceStale: false,
  openCheck: null,
  guard: null,
  swapFeeBps: 8,
  tradeFeeBps: 100,
  trims: null,
} as unknown as MarketSnapshot;

/** A constant-product pool with `depthUsd` of USDG a side and an 8 bps fee. */
const pool = (depthUsd: number): Quoter => ({
  quote: async (_p, _t, amountIn) => {
    const usd = (Number(amountIn) / 1e6) * (1 - 0.0008);
    const reserve = depthUsd / PRICE;
    return BigInt(Math.floor(((reserve * usd) / (depthUsd + usd)) * 1e6));
  },
  quoteIn: async (_p, _t, amountOut) => {
    const reserve = depthUsd / PRICE;
    const out = Number(amountOut) / 1e6;
    return BigInt(Math.ceil(((depthUsd * out) / (reserve - out) / (1 - 0.0008)) * 1e6));
  },
});
/** Every quote `underBps` below the oracle value. */
const flat = (underBps: bigint): Quoter => ({
  quote: async (_p, _t, amountIn) => (oracleAmountOut(amountIn, oraclePrice, "buyCollateral") * (BPS - underBps)) / BPS,
  quoteIn: async () => {
    throw new Error("unused");
  },
});

const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };
const equity = 10_000n * 10n ** 6n;
/** Worst case if every chunk fills at its floor, in bps of equity. */
function worstBps(c: NonNullable<Awaited<ReturnType<typeof planChunks>>>): number {
  const firstIn = c.first.equityLoan + c.first.borrowAssets;
  const fair = oracleAmountOut(firstIn, oraclePrice, "buyCollateral");
  const firstFloor = ((fair - c.first.minCollateralOut) * BPS) / fair;
  return Number((firstIn * firstFloor + (c.totalIn - firstIn) * BigInt(c.rest.maxOracleDeviationBps)) / equity);
}

describe("SDK-1: chunk orders keep the equity cap", () => {
  it("when the cap refuses one trade, the chunk route stays inside it too", async () => {
    // One 8x trade into an 8M-a-side pool moves the price ~1%: over the 2% equity cap, so the app offers chunks.
    await expect(
      planIncrease({ snap, position: empty, addLoan: equity, targetLeverage: 8, quoter: pool(8_000_000), maxEquityLossBps: 200 }),
    ).rejects.toBeInstanceOf(PriceDeviationError);
    const uncapped = (await planChunks({ snap, position: empty, addLoan: equity, targetLeverage: 8, quoter: pool(8_000_000) }))!;
    expect(worstBps(uncapped)).toBeGreaterThan(200);
    const capped = (await planChunks({ snap, position: empty, addLoan: equity, targetLeverage: 8, quoter: pool(8_000_000), maxEquityLossBps: 200 }))!;
    expect(worstBps(capped)).toBeLessThanOrEqual(200);
    expect(capped.chunks).toBeGreaterThanOrEqual(uncapped.chunks);
  });

  it("refuses chunks a pool too far under the oracle can't fill inside the cap, like one trade", async () => {
    await expect(
      planChunks({ snap, position: empty, addLoan: equity, targetLeverage: 8, quoter: flat(50n), maxEquityLossBps: 200 }),
    ).rejects.toBeInstanceOf(PriceDeviationError);
  });

  it("without a cap, plans as before", async () => {
    const c = (await planChunks({ snap, position: empty, addLoan: equity, targetLeverage: 8, quoter: pool(8_000_000) }))!;
    expect(c.firstMaxLossBps).toBe(180);
  });
});

describe("a repay-from-wallet close in a skate9 account", () => {
  it("previews skate9's fee taken in the asset", () => {
    const position = { collateral: 1_000n * 10n ** 6n, borrowShares: 0n, debt: 0n };
    const plan = planRepayClose({ snap, position, tradeFeeBps: 10 });
    expect(plan.returned).toBe(position.collateral - 1n * 10n ** 6n);
    expect(plan.preview.skateFee).toBeGreaterThan(0n);
    expect(planRepayClose({ snap, position }).returned).toBe(position.collateral);
  });
});
