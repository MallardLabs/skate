/**
 * Units the 2026-10-29 final dimensional analysis flagged in the SDK: the loan token's decimals come from the
 * deployment instead of a literal 6 (D-07), and a partial deleverage sizes its sale on what the account charges: the
 * pool's fee on the proceeds plus skate9's on the oracle value, which is more while the proceeds are under it (D-25).
 */
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { toRawDeployment } from "../scripts/deployments-lib.mjs";
import { getDeployment, poolKeyFor, toMarket, type RawMarket, type SkateMarket } from "../src/deployments";
import { collateralValue, leverageToBps, mulDivDown, ORACLE_PRICE_SCALE, toSharesDown } from "../src/math";
import { planDecrease } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";

describe("the loan token's decimals", () => {
  const raw: RawMarket = {
    symbol: "X",
    id: `0x${"44".repeat(32)}`,
    collateralToken: "0x0100000000000000000000000000000000000001",
    collateralDecimals: 18,
    feed: "0x0000000000000000000000000000000000000000",
    oracle: "0x0000000000000000000000000000000000000000",
    lltv: "770000000000000000",
    poolFee: 500,
    poolTickSpacing: 10,
    poolHooks: "0x0000000000000000000000000000000000000000",
  };
  const r = { usdg: "0x5000000000000000000000000000000000000005", usdgFeed: "0x0000000000000000000000000000000000000000", adaptiveCurveIrm: "0x0000000000000000000000000000000000000000" };

  it("come from the deployment, 6 when it doesn't say", () => {
    expect(toMarket({ ...r, loanDecimals: 18 } as never, raw).loan.decimals).toBe(18);
    expect(toMarket(r, raw).loan.decimals).toBe(6);
    for (const m of getDeployment(46630).markets) expect(m.loan.decimals).toBe(6);
  });

  it("are copied from the deployment file when it has them", () => {
    const file = { chainId: 46630, markets: {} };
    expect((toRawDeployment("46630.json", { ...file, loanDecimals: 18 }) as { loanDecimals?: number }).loanDecimals).toBe(18);
    expect("loanDecimals" in toRawDeployment("46630.json", file)).toBe(false);
  });
});

describe("a partial deleverage's fee model", () => {
  const USDG = getAddress("0x5000000000000000000000000000000000000005");
  const NVDA = getAddress("0x0100000000000000000000000000000000000001");
  const ZERO = getAddress("0x0000000000000000000000000000000000000000");
  const market: SkateMarket = {
    symbol: "NVDA",
    id: `0x${"11".repeat(32)}`,
    params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770_000_000_000_000_000n },
    collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
    loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
    pool: poolKeyFor(NVDA, USDG, 10_000, 200, ZERO),
    vault: false,
  };
  const P = usdToOraclePrice(market, 180);
  const NOW = 1_790_000_000n;
  const state = { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: NOW, fee: 0n };
  const snap = {
    market,
    timestamp: NOW,
    state,
    oraclePrice: P,
    swapFeeBps: 100,
    swapFeePips: 10_000,
    priceUpdatedAt: Number(NOW),
    priceStale: false,
    openCheck: "ok",
    tradeFeeBps: 100,
    accountVersion: 10,
    guard: null,
    trims: null,
  } as unknown as MarketSnapshot;
  // A 1% pool, no impact.
  const quoter: Quoter = {
    quote: async (_p, tokenIn, amountIn) => (tokenIn === USDG ? (amountIn * ORACLE_PRICE_SCALE * 9_900n) / P / 10_000n : (amountIn * P * 9_900n) / ORACLE_PRICE_SCALE / 10_000n),
    quoteIn: async () => 0n,
  };

  it("sizes the sale on the pool's fee plus skate9's on the oracle value", async () => {
    const debt = 4_000n * 10n ** 6n;
    const position = { collateral: 30n * 10n ** 18n, debt, borrowShares: toSharesDown(debt, state.totalBorrowAssets, state.totalBorrowShares) };
    const plan = await planDecrease({ snap, position, targetLeverage: 1.2, quoter, tradeFeeBps: 100 });
    // S·P = (V − L·eq) / (1 − L·f), f = 1% + 1%.
    const V = collateralValue(position.collateral, P);
    const L = leverageToBps(1.2);
    const num = V - (L * (V - debt)) / 10_000n;
    const sellValue = (num * 10_000n * 10_000n) / (10_000n * 10_000n - L * 200n);
    expect(plan.args.collateralToSell).toBe(mulDivDown(sellValue, ORACLE_PRICE_SCALE, P));
  });
});
