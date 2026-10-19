/**
 * Fixes from the 2026-10-18 audit (audits/skate-2026-10-18/REMEDIATION-PLAN.md): chunk orders keep the equity cap the
 * one-trade path keeps (SDK-1), and the fee estimate charges the shares the account charges (MATH-2).
 */
import { describe, expect, it } from "vitest";
import { feeOwed } from "../src/account";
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
  skateFeeBps: 100,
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

describe("MATH-2: the fee estimate charges the shares the account charges", () => {
  const shares = 100_000n * 10n ** 12n;
  const after = { ...snap.state, totalBorrowAssets: snap.state.totalBorrowAssets * 101n / 100n };
  const s = { state: after, skateFeeBps: 1_000 } as unknown as MarketSnapshot;
  const checkpoint = ((snap.state.totalBorrowAssets + 1n) * 10n ** 36n) / (snap.state.totalBorrowShares + 10n ** 6n);
  const held = { borrowShares: shares, collateral: 1_000n * 10n ** 6n };
  const fees = { pendingFee: 0n, feeCheckpoint: checkpoint, feeRate: 1_000, held };

  it("after an outside repay with the collateral untouched, charges the shares the account last held", () => {
    const live = { borrowShares: shares / 100n, collateral: held.collateral };
    expect(feeOwed(s, live, fees)).toBe(feeOwed(s, shares, fees));
    expect(feeOwed(s, live, fees)).toBeGreaterThan(feeOwed(s, live.borrowShares, { ...fees, held: null }) * 50n);
  });

  it("after a trim (collateral taken too), charges the shares left", () => {
    const live = { borrowShares: shares / 2n, collateral: held.collateral / 2n };
    expect(feeOwed(s, live, fees)).toBe(feeOwed(s, shares / 2n, fees));
  });

  it("previews the fee taken in collateral when no debt is left", () => {
    const position = { collateral: 1_000n * 10n ** 6n, borrowShares: 0n, debt: 0n };
    const plan = planRepayClose({ snap, position, feeOwed: 10n * 10n ** 6n });
    expect(plan.preview.skateFee).toBe(10n * 10n ** 6n);
    expect(plan.returned).toBeLessThan(position.collateral);
    expect(plan.returned).toBeGreaterThan((position.collateral * 98n) / 100n);
  });
});
