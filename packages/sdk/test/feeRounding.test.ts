/**
 * skate9's fee rounds up from account v9 on, down before (B:L-25). The planners size what a v9 account swaps and
 * returns on the rounded-up fee, or an exact route (the vault router) gets a unit less than it was told to expect.
 */
import { describe, expect, it } from "vitest";
import { nextChunkSwapIn } from "../src/chunks";
import { poolKeyFor, type SkateMarket } from "../src/deployments";
import { feeRoundsUp, grossOfTradeFee, planIncrease, planRepayClose, saleFee, tradeFee } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";

const USDG = "0x5000000000000000000000000000000000000005" as const;
const NVDA = "0x0100000000000000000000000000000000000001" as const;
const ZERO = "0x0000000000000000000000000000000000000000" as const;
const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770000000000000000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const P = usdToOraclePrice(market, 180);
const snapAt = (accountVersion: number | null) =>
  ({
    market,
    timestamp: 1_790_000_000n,
    state: { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: 0n, fee: 0n },
    oraclePrice: P,
    priceUpdatedAt: 1_790_000_000,
    priceStale: false,
    openCheck: "ok",
    swapFeeBps: 5,
    tradeFeeBps: 10,
    accountVersion,
  }) as unknown as MarketSnapshot;
const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) => (tokenIn === USDG ? (amountIn * 10n ** 36n) / P : (amountIn * P) / 10n ** 36n),
  quoteIn: async (_p, tokenIn, amountOut) => (tokenIn === USDG ? (amountOut * P) / 10n ** 36n + 1n : (amountOut * 10n ** 36n) / P + 1n),
};

describe("fee rounding by account version", () => {
  it("rounds up from v9, down before", () => {
    expect(feeRoundsUp(9)).toBe(true);
    expect(feeRoundsUp(8)).toBe(false);
    expect(feeRoundsUp(7.1)).toBe(false);
    expect(tradeFee(999n, 10)).toBe(0n);
    expect(tradeFee(999n, 10, true)).toBe(1n);
    expect(tradeFee(1_000n, 10, true)).toBe(1n);
    expect(tradeFee(1_001n, 10, true)).toBe(2n);
    expect(saleFee(999n, 500n, 10, true)).toBe(1n);
  });

  it("grosses up on the rounded-up fee", () => {
    for (const net of [1n, 999n, 1_000n, 123_456_789n]) {
      for (const bps of [1, 10, 100]) {
        const g = grossOfTradeFee(net, bps, true);
        expect(g - tradeFee(g, bps, true)).toBeGreaterThanOrEqual(net);
        expect(g - 1n - tradeFee(g - 1n, bps, true)).toBeLessThan(net);
      }
    }
  });

  it("sizes a v9 open's route on what the account will actually swap", async () => {
    for (const [version, up] of [
      [9, true],
      [8, false],
    ] as const) {
      const p = await planIncrease({ snap: snapAt(version), position: { collateral: 0n, debt: 0n, borrowShares: 0n }, addLoan: 1_000_000_123n, targetLeverage: 2, quoter, tradeFeeBps: 10 });
      const amountIn = p.args.borrowAssets + p.args.equityLoan;
      expect(p.args.routeIn! + tradeFee(amountIn, 10, up), `v${version}`).toBe(amountIn);
    }
    // A plan for a holder on another version than the snapshot's says so.
    const old = await planIncrease({ snap: snapAt(9), position: { collateral: 0n, debt: 0n, borrowShares: 0n }, addLoan: 1_000_000_123n, targetLeverage: 2, quoter, tradeFeeBps: 10, accountVersion: 8 });
    const amountIn = old.args.borrowAssets + old.args.equityLoan;
    expect(old.args.routeIn! + tradeFee(amountIn, 10)).toBe(amountIn);
  });

  it("returns what a v9 account keeps on a repay close", () => {
    const position = { collateral: 999n, borrowShares: 0n, debt: 0n };
    expect(planRepayClose({ snap: snapAt(9), position, tradeFeeBps: 10 }).returned).toBe(998n);
    expect(planRepayClose({ snap: snapAt(8), position, tradeFeeBps: 10 }).returned).toBe(999n);
  });

  it("splits a v9 order's next chunk on the rounded-up fee", () => {
    const o = { loanLeft: 0n, borrowLeft: 1_999n, chunksLeft: 1, feeBps: 10 };
    expect(nextChunkSwapIn({ ...o, version: 9 }, 10)).toBe(1_997n);
    expect(nextChunkSwapIn(o, 10)).toBe(1_998n);
  });
});
