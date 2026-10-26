/**
 * Exits against a frozen-high oracle (B:L-12): the default 150 bps refuses a sale the account would allow up to
 * 2,000 bps under the oracle. An exit may opt into the widest limit the account accepts, explicitly; the default stays
 * 150, and a limit past the account's is refused at planning instead of failing at encode time.
 */
import { decodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbiV8 } from "../src/abis";
import { accountReduceTx } from "../src/account";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { ORACLE_PRICE_SCALE } from "../src/math";
import { planClose, planDecrease, widestExitDeviationBps } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import { DEFAULT_SLIPPAGE_BPS, MAX_SELL_TOLERANCE_BPS, PriceDeviationError, type Quoter } from "../src/swap";

const USDG = getAddress("0x1000000000000000000000000000000000000001");
const NVDA = getAddress("0x2000000000000000000000000000000000000002");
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
const deployment = {
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: getAddress("0xc0000000000000000000000000000000000000c0") },
  accounts: { factory: ZERO, implementation: ZERO, version: 8 },
  previousAccounts: null,
} as unknown as SkateDeployment;
// The oracle froze at 178 while the market moved to about 172.
const PRICE = usdToOraclePrice(market, 178);
const snap = {
  market,
  timestamp: 1_790_400_000n,
  state: { totalSupplyAssets: 10n ** 13n, totalSupplyShares: 10n ** 19n, totalBorrowAssets: 3_600n * 10n ** 6n, totalBorrowShares: 3_600n * 10n ** 12n, lastUpdate: 1_790_400_000n, fee: 0n },
  oraclePrice: PRICE,
  priceUpdatedAt: 1_790_000_000,
  priceStale: true,
  openCheck: "stale",
  swapFeeBps: 5,
  tradeFeeBps: 10,
} as unknown as MarketSnapshot;
const quoter: Quoter = {
  quote: async (_p, tokenIn: Address, amountIn) =>
    (((tokenIn === USDG ? (amountIn * ORACLE_PRICE_SCALE) / PRICE : (amountIn * PRICE) / ORACLE_PRICE_SCALE)) * 9_660n) / 10_000n,
  quoteIn: async (_p, tokenIn: Address, amountOut) =>
    ((tokenIn === USDG ? (amountOut * PRICE) / ORACLE_PRICE_SCALE : (amountOut * ORACLE_PRICE_SCALE) / PRICE) * 10_000n) / 9_660n + 1n,
};
const position = { collateral: 30n * 10n ** 18n, borrowShares: 3_600n * 10n ** 12n, debt: 3_600n * 10n ** 6n };

describe("exit oracle limit", () => {
  it("keeps the default at 150 bps, which refuses the frozen-oracle sale", async () => {
    await expect(planClose({ snap, position, receive: "loan", tradeFeeBps: 10, quoter })).rejects.toBeInstanceOf(PriceDeviationError);
    await expect(planDecrease({ snap, position, targetLeverage: 1.5, tradeFeeBps: 10, quoter })).rejects.toBeInstanceOf(PriceDeviationError);
  });

  it("lets an exit opt into the widest limit the account accepts, slippage included", async () => {
    expect(widestExitDeviationBps()).toBe(MAX_SELL_TOLERANCE_BPS - DEFAULT_SLIPPAGE_BPS);
    expect(widestExitDeviationBps(100)).toBe(1_900);
    const wide = widestExitDeviationBps();
    const close = await planClose({ snap, position, receive: "loan", tradeFeeBps: 10, quoter, maxOracleDeviationBps: wide });
    expect(close.preview.maxLossBps).toBe(MAX_SELL_TOLERANCE_BPS);
    const tx = accountReduceTx({ deployment, market, account: { kind: "account", address: ZERO, deployed: true } }, close.args, close.preview.maxLossBps);
    expect((decodeFunctionData({ abi: accountAbiV8, data: tx.data }).args![0] as { maxOracleDeviationBps: number }).maxOracleDeviationBps).toBe(2_000);
    await expect(planDecrease({ snap, position, targetLeverage: 1.5, tradeFeeBps: 10, quoter, maxOracleDeviationBps: wide })).resolves.toBeDefined();
  });

  it("refuses a limit past the account's at planning", async () => {
    await expect(planClose({ snap, position, receive: "loan", tradeFeeBps: 10, quoter, maxOracleDeviationBps: 1_990 })).rejects.toThrow(/2000/);
    await expect(
      planClose({ snap, position, receive: "collateral", tradeFeeBps: 10, quoter, maxOracleDeviationBps: 1_950, slippageBps: 100 }),
    ).rejects.toThrow(/2000/);
  });
});
