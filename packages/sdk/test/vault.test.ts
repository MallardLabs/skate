/**
 * Vault markets (spUSDG): the collateral is an ERC-4626 vault on USDG, bought and sold at the vault's own rate through
 * SkateVaultRouter, with no pool. Quotes, legs, plans and the account transactions that carry them.
 */
import { decodeFunctionData, getAddress, maxUint256, type Hex, type PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbiV8, vaultAbi, vaultRouterAbi } from "../src/abis";
import { accountOpenTx, accountReduceTx, marketLeg, routeTolerance, vaultLeg, type AccountHolder } from "../src/account";
import { planChunks } from "../src/chunks";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { toAssetsUp } from "../src/math";
import { planClose, planIncrease } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot, UserPosition } from "../src/reads";
import {
  assertSkatePool,
  isVaultPool,
  marketQuoter,
  readVaultSaleCapacity,
  VAULT_SALE_HEADROOM_BPS,
  VaultLiquidityError,
  vaultQuoter,
  type Quoter,
} from "../src/swap";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const SPUSDG = getAddress("0x0648D9f42D8DCA4EB3B1f9404Dda30B3Cd0Dfd71");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const VAULT_ROUTER = getAddress("0xc02E9b47d17dA2adECb1cF70d79dD0a96fb4b0B0");
const UNIVERSAL_ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const NOW = 1_790_000_000n;

const spUSDG: SkateMarket = {
  symbol: "spUSDG",
  id: `0x${"22".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: SPUSDG, oracle: ZERO, irm: ZERO, lltv: 915000000000000000n },
  collateral: { address: SPUSDG, symbol: "spUSDG", decimals: 6, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(SPUSDG, USDG, 0, 0, ZERO),
  vault: true,
};

const nvda: SkateMarket = {
  ...spUSDG,
  symbol: "NVDA",
  params: { ...spUSDG.params, collateralToken: NVDA, lltv: 770000000000000000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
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
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: UNIVERSAL_ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: ZERO, implementation: ZERO, version: 8 },
  previousAccounts: null,
  olderAccounts: [],
  vaultRouter: VAULT_ROUTER,
  markets: [spUSDG, nvda],
};

const account: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true };

/** The vault's rate: 1.011447 USDG per share (Spark's spUSDG on 2026-10-19). */
const RATE = 1_011_447n;
const vault: Quoter = {
  quote: async (_pool, tokenIn, amountIn) => (tokenIn === SPUSDG ? (amountIn * RATE) / 10n ** 6n : (amountIn * 10n ** 6n) / RATE),
  quoteIn: async (_pool, tokenIn, amountOut) =>
    tokenIn === SPUSDG ? (amountOut * 10n ** 6n + RATE - 1n) / RATE : (amountOut * RATE + 10n ** 6n - 1n) / 10n ** 6n,
};

const state = {
  totalSupplyAssets: 10_000_000n * 10n ** 6n,
  totalSupplyShares: 10_000_000n * 10n ** 12n,
  totalBorrowAssets: 9_000_000n * 10n ** 6n,
  totalBorrowShares: 9_000_000n * 10n ** 12n,
  lastUpdate: NOW,
  fee: 0n,
};

const oraclePrice = usdToOraclePrice(spUSDG, 1.011447);
const snap: MarketSnapshot = {
  market: spUSDG,
  timestamp: NOW,
  state,
  borrowRatePerSecond: 0n,
  borrowApy: 0.031,
  supplyApy: 0.028,
  utilization: 0.9,
  liquidity: 1_000_000n * 10n ** 6n,
  oraclePrice,
  priceUsd: 1.011447,
  priceUpdatedAt: Number(NOW),
  priceStale: false,
  openCheck: "ok",
  guard: { maxAge: [0, 0, 0, 0], maxPremiumBps: 50, minChunk: 100_000_000n, poolId: `0x${"00".repeat(32)}` },
  swapFeeBps: 0,
  poolPrice: oraclePrice,
  poolDeviationBps: 0,
  tradeFeeBps: 1,
  trims: null,
};

const empty: UserPosition = { collateral: 0n, borrowShares: 0n, debt: 0n };

describe("vault legs", () => {
  const router = (data: Hex) => decodeFunctionData({ abi: vaultRouterAbi, data });

  it("buys shares with a router deposit and sells them with a redeem of exact amounts, paid to the account", () => {
    const buy = vaultLeg(deployment, spUSDG, USDG, ACCOUNT, 1_000n, 990n);
    expect(buy).toMatchObject({ target: VAULT_ROUTER, spender: ZERO, prefund: true });
    expect(router(buy.data)).toEqual({ functionName: "deposit", args: [SPUSDG, ACCOUNT, 1_000n, 990n] });
    const sell = vaultLeg(deployment, spUSDG, SPUSDG, ACCOUNT, 1_000n, 1_010n);
    expect(router(sell.data)).toEqual({ functionName: "redeem", args: [SPUSDG, ACCOUNT, 1_000n, 1_010n] });
  });

  it("refuses a market that isn't a vault, a deployment without a router, no amount or minimum, and a foreign token", () => {
    expect(() => vaultLeg(deployment, nvda, USDG, ACCOUNT, 1n, 1n)).toThrow(/isn't a vault market/);
    expect(() => vaultLeg({ ...deployment, vaultRouter: null }, spUSDG, USDG, ACCOUNT, 1n, 1n)).toThrow(/no vault router/);
    expect(() => vaultLeg(deployment, spUSDG, USDG, ACCOUNT, 0n, 1n)).toThrow(/no amount/);
    expect(() => vaultLeg(deployment, spUSDG, USDG, ACCOUNT, 1n, 0n)).toThrow(/no minimum/);
    expect(() => vaultLeg(deployment, spUSDG, NVDA, ACCOUNT, 1n, 1n)).toThrow(/is not in spUSDG/);
  });

  it("marketLeg picks the vault for a vault market and UniversalRouter for a pool market, each with the amount", () => {
    const b = { minAmountOut: 5n, minPriceX36: 1n, deadline: NOW + 600n };
    expect(marketLeg(deployment, spUSDG, USDG, ACCOUNT, b, 7n).target).toBe(VAULT_ROUTER);
    expect(() => marketLeg(deployment, spUSDG, USDG, ACCOUNT, b)).toThrow(/needs the amount/);
    expect(marketLeg(deployment, nvda, USDG, ACCOUNT, b, 7n).target).toBe(UNIVERSAL_ROUTER);
    // A pool needs it too now: UniversalRouter settles exactly that (2026-10-29 S-01).
    expect(() => marketLeg(deployment, nvda, USDG, ACCOUNT, b)).toThrow(/needs the amount/);
  });

  it("asks the account for at least 1 bp of oracle tolerance on a vault market", () => {
    expect(routeTolerance(spUSDG, 0, "buy")).toBe(1);
    expect(routeTolerance(spUSDG, 0.2, "sell")).toBe(1);
    expect(routeTolerance(spUSDG, 12, "buy")).toBe(12);
    expect(routeTolerance(nvda, 0, "buy")).toBe(0);
  });

  it("a vault market has no pool to swap in", () => {
    expect(isVaultPool(spUSDG.pool)).toBe(true);
    expect(isVaultPool(nvda.pool)).toBe(false);
    expect(() => assertSkatePool(spUSDG)).toThrow(/goes through its vault/);
  });
});

describe("vault quotes", () => {
  /**
   * A client whose readContract answers the vault's previews at RATE and USDG's balanceOf with `idle` USDG in the vault,
   * recording what was asked.
   */
  function fakeClient(idle = 10n ** 18n) {
    const calls: { address: string; functionName: string }[] = [];
    const client = {
      readContract: async ({ address, functionName, args }: { address: string; functionName: string; args: [bigint] }) => {
        calls.push({ address, functionName });
        const a = args[0];
        if (functionName === "balanceOf") return idle;
        if (functionName === "previewDeposit" || functionName === "convertToShares") return (a * 10n ** 6n) / RATE;
        return functionName === "convertToAssets" ? (a * RATE) / 10n ** 6n : a;
      },
    } as unknown as PublicClient;
    return { client, calls };
  }

  it("quotes buys and sales with the vault's previews, whichever side it sorts on", async () => {
    const { client, calls } = fakeClient();
    const q = vaultQuoter(client, USDG);
    expect(await q.quote(spUSDG.pool, USDG, 1_011_447n)).toBe(1_000_000n);
    expect(await q.quote(spUSDG.pool, SPUSDG, 1_000_000n)).toBe(1_011_447n);
    await q.quoteIn(spUSDG.pool, USDG, 7n);
    await q.quoteIn(spUSDG.pool, SPUSDG, 9n);
    expect(calls.map((c) => [c.address, c.functionName])).toEqual([
      [SPUSDG, "previewDeposit"],
      [SPUSDG, "convertToAssets"],
      [USDG, "balanceOf"],
      [SPUSDG, "previewMint"],
      [USDG, "balanceOf"],
      [SPUSDG, "previewWithdraw"],
    ]);
    expect(await q.quote(spUSDG.pool, USDG, 0n)).toBe(0n);
    expect(calls).toHaveLength(6);
  });

  it("refuses a sale the vault can't pay from its idle USDG, with a typed error", async () => {
    const { client } = fakeClient(1_000_000n);
    const q = vaultQuoter(client, USDG);
    await expect(q.quote(spUSDG.pool, SPUSDG, 1_000_000n)).rejects.toBeInstanceOf(VaultLiquidityError);
    await expect(q.quoteIn(spUSDG.pool, SPUSDG, 1_000_001n)).rejects.toThrow(/short of USDG right now/);
    // Buying is unaffected, and so is a sale within what's idle.
    expect(await q.quote(spUSDG.pool, USDG, 1_011_447n)).toBe(1_000_000n);
    expect(await q.quoteIn(spUSDG.pool, SPUSDG, 1_000_000n)).toBe(1_000_000n);
  });

  // Spark short of USDG: the most it can pay now is what the app can offer as a smaller reduce. maxRedeem is no use,
  // since an account's shares sit in Morpho (maxRedeem(account) is 0).
  it("sizes the largest sale the vault can pay from its idle USDG, less headroom", async () => {
    const idle = 1_000_000_000n; // 1,000 USDG
    const assets = idle - (idle * BigInt(VAULT_SALE_HEADROOM_BPS) + 9_999n) / 10_000n;
    const shares = (assets * 10n ** 6n) / RATE;
    const { client } = fakeClient(idle);
    expect(await readVaultSaleCapacity(client, USDG, SPUSDG)).toEqual({ idle, assets, shares });
    expect((shares * RATE) / 10n ** 6n).toBeLessThanOrEqual(idle);

    const err = await vaultQuoter(client, USDG)
      .quote(spUSDG.pool, SPUSDG, 8_000_000_000n)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultLiquidityError);
    expect((err as VaultLiquidityError).maxShares).toBe(shares);
    expect((err as VaultLiquidityError).maxAssets).toBe(assets);
    // The capacity itself quotes without an error.
    expect(await vaultQuoter(client, USDG).quote(spUSDG.pool, SPUSDG, shares)).toBe((shares * RATE) / 10n ** 6n);
  });

  it("offers no sale when the vault holds nothing idle", async () => {
    const { client } = fakeClient(0n);
    expect(await readVaultSaleCapacity(client, USDG, SPUSDG)).toEqual({ idle: 0n, assets: 0n, shares: 0n });
  });

  it("marketQuoter sends vault markets to the vault, pool markets to V4Quoter", async () => {
    const { client, calls } = fakeClient();
    const sims: string[] = [];
    (client as unknown as { simulateContract: unknown }).simulateContract = async ({ functionName }: { functionName: string }) => {
      sims.push(functionName);
      return { result: [123n] };
    };
    const q = marketQuoter(client, deployment);
    await q.quote(spUSDG.pool, USDG, 1n);
    expect(await q.quote(nvda.pool, USDG, 1n)).toBe(123n);
    expect(calls.map((c) => c.functionName)).toEqual(["previewDeposit"]);
    expect(sims).toEqual(["quoteExactInputSingle"]);
  });

  it("uses the vault ABI's preview functions", () => {
    const names = vaultAbi.filter((x) => x.type === "function").map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(["previewDeposit", "previewMint", "previewRedeem", "previewWithdraw"]));
  });
});

describe("planning a vault loop", () => {
  it("lands a 5x loop on target with no pool fee, and the account deposits through the router", async () => {
    const plan = await planIncrease({ snap, position: empty, addLoan: 2_000n * 10n ** 6n, targetLeverage: 5, quoter: vault, tradeFeeBps: 1 });
    expect(plan.preview.metrics.leverage).toBeCloseTo(5, 1);
    // No pool fee and no impact: the only cost is the slippage buffer on the minimum, not a real loss.
    expect(plan.preview.swapCost).toBeLessThan(10n ** 6n);

    const tx = accountOpenTx({ deployment, market: spUSDG, account }, plan.args, plan.preview.maxLossBps);
    const { args } = decodeFunctionData({ abi: accountAbiV8, data: tx.data });
    const p = args![0] as { swap: { target: string; prefund: boolean; data: Hex }; minCollateralOut: bigint };
    expect(p.swap.target).toBe(VAULT_ROUTER);
    expect(p.swap.prefund).toBe(true);
    const leg = decodeFunctionData({ abi: vaultRouterAbi, data: p.swap.data });
    expect(leg.functionName).toBe("deposit");
    // Exactly what the account prefunds: the 10,000-odd USDG put in, less skate9's 1 bp.
    const amountIn = plan.args.borrowAssets + plan.args.equityLoan;
    expect(plan.args.routeIn).toBe(amountIn - (amountIn * 1n) / 10_000n);
    expect(leg.args).toEqual([SPUSDG, ACCOUNT, plan.args.routeIn, p.minCollateralOut]);
  });

  it("closes by redeeming through the router", async () => {
    const borrowShares = 8_000n * 10n ** 12n;
    const position: UserPosition = {
      collateral: 9_880n * 10n ** 6n,
      borrowShares,
      debt: toAssetsUp(borrowShares, state.totalBorrowAssets, state.totalBorrowShares),
    };
    const plan = await planClose({ snap, position, receive: "loan", quoter: vault, tradeFeeBps: 1 });
    const tx = accountReduceTx({ deployment, market: spUSDG, account }, plan.args, plan.preview.maxLossBps);
    const { args } = decodeFunctionData({ abi: accountAbiV8, data: tx.data });
    const p = args![0] as { collateralToSell: bigint; minLoanOut: bigint; swap: { target: string; data: Hex } };
    expect(p.collateralToSell).toBe(maxUint256);
    expect(p.swap.target).toBe(VAULT_ROUTER);
    const leg = decodeFunctionData({ abi: vaultRouterAbi, data: p.swap.data });
    expect(leg.functionName).toBe("redeem");
    // Selling everything: the router redeems the whole balance the account sends (maxUint256), not the amount seen at
    // planning, so a trim landing first can't make the close revert (v8, DOS-4).
    expect(leg.args).toEqual([SPUSDG, ACCOUNT, maxUint256, p.minLoanOut]);
  });

  it("offers no chunks: a vault fills any size at one rate", async () => {
    const plan = await planChunks({ snap, position: empty, addLoan: 2_000_000n * 10n ** 6n, targetLeverage: 5, quoter: vault, tradeFeeBps: 1 });
    expect(plan).toBeNull();
  });
});
