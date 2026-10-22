/**
 * Pool fees (B:I-13): a v4 pool's LP fee is in pips (hundredths of a bip), so a 2.5 bps pool is 250. Planning rounds
 * it up to whole bps in bigint math, and a dynamic-fee pool, whose key carries a flag instead of a fee, is refused.
 */
import { describe, expect, it } from "vitest";
import { toRawDeployment } from "../scripts/deployments-lib.mjs";
import { getDeployment, getMarket, poolKeyFor, type SkateMarket } from "../src/deployments";
import { planDecrease, planIncrease, poolFeeBps } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import { readMarketSnapshot, type MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";
import { stubClient } from "./stubClient";

const d = getDeployment(46630);
const nvda = getMarket(d, "NVDA");
const withFee = (fee: number): SkateMarket => ({
  ...nvda,
  pool: poolKeyFor(nvda.collateral.address, nvda.loan.address, fee, nvda.pool.tickSpacing, nvda.pool.hooks),
});
const DYNAMIC = 0x800000;

// A pool at the oracle price, with no fee or impact.
const P = usdToOraclePrice(nvda, 180);
const buying = (t: string) => t === nvda.loan.address;
const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) => (buying(tokenIn) ? (amountIn * 10n ** 36n) / P : (amountIn * P) / 10n ** 36n),
  quoteIn: async (_p, tokenIn, amountOut) => (buying(tokenIn) ? (amountOut * P) / 10n ** 36n + 1n : (amountOut * 10n ** 36n) / P + 1n),
};

describe("pool fees in pips", () => {
  it("snapshots a 2.5 bps pool as 250 pips, 3 bps rounded up", async () => {
    const m = withFee(250);
    const { client } = stubClient();
    const snap = await readMarketSnapshot(client, { ...d, markets: [m] }, m);
    expect(snap.swapFeePips).toBe(250);
    expect(snap.swapFeeBps).toBe(3);
  });

  it("refuses a dynamic-fee pool", async () => {
    const m = withFee(DYNAMIC);
    const { client } = stubClient();
    await expect(readMarketSnapshot(client, { ...d, markets: [m] }, m)).rejects.toThrow(/dynamic-fee/);
    expect(() => poolFeeBps({ swapFeeBps: 0, swapFeePips: DYNAMIC })).toThrow(/dynamic-fee/);
  });

  it("rounds up in bigint, whatever the snapshot carries", () => {
    expect(poolFeeBps({ swapFeeBps: 3, swapFeePips: 250 })).toBe(3n);
    expect(poolFeeBps({ swapFeeBps: 5, swapFeePips: 500 })).toBe(5n);
    expect(poolFeeBps({ swapFeeBps: 0.01 })).toBe(1n);
    expect(poolFeeBps({ swapFeeBps: 2.5 })).toBe(3n);
  });

  it("plans on a fractional-bps pool instead of throwing a RangeError", async () => {
    const snap = {
      market: withFee(250),
      timestamp: 1_790_000_000n,
      oraclePrice: P,
      swapFeeBps: 2.5,
      priceUpdatedAt: 1_790_000_000,
      priceStale: false,
      openCheck: null,
      state: { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: 1_790_000_000n, fee: 0n },
    } as unknown as MarketSnapshot;
    const open = await planIncrease({ snap, position: { collateral: 0n, borrowShares: 0n, debt: 0n }, addLoan: 1_000n * 10n ** 6n, targetLeverage: 2, quoter });
    expect(open.args.borrowAssets).toBeGreaterThan(0n);
    const position = { collateral: 10n * 10n ** 18n, debt: 900n * 10n ** 6n, borrowShares: 900n * 10n ** 12n };
    await expect(planDecrease({ snap, position, targetLeverage: 1.5, quoter })).resolves.toBeDefined();
  });

  it("keeps a dynamic-fee pool out of the generated deployment", () => {
    const json = {
      chainId: 46630,
      markets: { X: { symbol: "X", id: "0x01", poolFee: DYNAMIC, poolTickSpacing: 10, collateralDecimals: 18, lltv: "1" } },
    };
    expect(() => toRawDeployment("46630.json", json)).toThrow(/dynamic-fee/);
  });
});
