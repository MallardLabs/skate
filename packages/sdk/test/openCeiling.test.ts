/**
 * The LTV ceiling on opens (B:L-13). The app sizes a borrow from what its read RPC reports, and the chain checked only
 * Morpho's LLTV. Planners now return the highest LTV the plan may land at (its worst accepted fill, plus a small
 * margin, never past the LLTV), and a v9 account reverts an open that lands above it: a phantom balance on a lying
 * RPC makes the real open land far above, so it reverts instead of leaving the owner near liquidation.
 */
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbi } from "../src/abis";
import { accountOpenTx } from "../src/account";
import { planChunks } from "../src/chunks";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { collateralValue, WAD } from "../src/math";
import { OPEN_LTV_MARGIN, planIncrease } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const NOW = 1_790_000_000n;
const LLTV = 770_000_000_000_000_000n;

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: LLTV },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const deployment: SkateDeployment = {
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ZERO,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: getAddress("0xc0000000000000000000000000000000000000c0") },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: ZERO, implementation: ZERO, version: 9 },
  previousAccounts: null,
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
};
const oraclePrice = usdToOraclePrice(market, 180);
const snap = {
  market,
  timestamp: NOW,
  state: { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: NOW, fee: 0n },
  oraclePrice,
  priceUpdatedAt: Number(NOW),
  priceStale: false,
  openCheck: "ok",
  guard: { maxAge: [0, 0, 0, 0], maxPremiumBps: 300, minChunk: 100_000_000n, poolId: `0x${"0".repeat(64)}` },
  swapFeeBps: 5,
  tradeFeeBps: 10,
  trims: null,
  trimsUnknown: false,
} as unknown as MarketSnapshot;

// A deep pool at the oracle price with a 5 bps fee, both ways.
const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) =>
    tokenIn === USDG ? (((amountIn * 9995n) / 10000n) * 10n ** 36n) / oraclePrice : (((amountIn * 9995n) / 10000n) * oraclePrice) / 10n ** 36n,
  quoteIn: async (_p, tokenIn, amountOut) =>
    tokenIn === USDG ? (((amountOut * oraclePrice) / 10n ** 36n) * 10000n) / 9995n + 1n : (((amountOut * 10n ** 36n) / oraclePrice) * 10000n) / 9995n + 1n,
};
const deposit = 1_000n * 10n ** 6n;
const empty = { collateral: 0n, borrowShares: 0n, debt: 0n };
const plan = (reported: typeof empty, targetLeverage = 2) =>
  planIncrease({ snap, position: reported, addLoan: deposit, targetLeverage, tradeFeeBps: 10, quoter });

/** The real position's LTV after the open lands (an empty account, an honest pool): what checkLtv compares. */
function realLtv(p: Awaited<ReturnType<typeof plan>>) {
  const swapIn = p.args.borrowAssets + deposit - ((p.args.borrowAssets + deposit) * 10n) / 10000n;
  const bought = (((swapIn * 9995n) / 10000n) * 10n ** 36n) / oraclePrice;
  return (p.args.borrowAssets * WAD) / collateralValue(bought, oraclePrice);
}

describe("open LTV ceiling", () => {
  it("covers the plan's worst accepted fill, with a small margin", async () => {
    const p = await plan(empty);
    const worst = (p.preview.debt * WAD) / collateralValue(p.args.minCollateralOut, oraclePrice);
    expect(p.args.maxLtv).toBeGreaterThan(worst);
    expect(p.args.maxLtv).toBeLessThanOrEqual(worst + OPEN_LTV_MARGIN + 1n);
    // An honest open lands under it.
    expect(realLtv(p)).toBeLessThan(p.args.maxLtv!);
  });

  it("stops an open sized on a phantom balance", async () => {
    const phantom = { collateral: (2_070n * 10n ** 18n) / 180n, borrowShares: 0n, debt: 0n };
    const p = await plan(phantom);
    // The plan thinks it lands near 2x, but the real account lands past 75%: v9's checkLtv reverts it.
    expect(realLtv(p)).toBeGreaterThan(750_000_000_000_000_000n);
    expect(realLtv(p)).toBeGreaterThan(p.args.maxLtv!);
  });

  it("never passes the LLTV", async () => {
    const p = await plan(empty, 4.3);
    expect(p.args.maxLtv).toBeLessThanOrEqual(LLTV);
  });

  it("goes on chain for a v9 account", async () => {
    const p = await plan(empty);
    const tx = accountOpenTx({ deployment, market, account: { kind: "account", address: ACCOUNT, deployed: true } }, p.args, p.preview.maxLossBps);
    expect((decodeFunctionData({ abi: accountAbi, data: tx.data }).args![0] as { maxLtv: bigint }).maxLtv).toBe(p.args.maxLtv);
  });

  it("gives a chunk order's first chunk the order's ceiling", async () => {
    const big = await planChunks({ snap, position: empty, addLoan: 30_000n * 10n ** 6n, targetLeverage: 2, quoter, tradeFeeBps: 10 });
    expect(big!.first.maxLtv).toBe(big!.rest.maxLtv);
  });
});
