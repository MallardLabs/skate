/**
 * Repaying from the wallet: a close (or a partial repay) with no swap. The bundle pulls USDG, repays by shares,
 * withdraws the collateral and sweeps what's left, and never calls the router, so the pool's price can't touch it.
 */
import { decodeFunctionData, getAddress, maxUint256, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { generalAdapter1Abi, morphoAbi } from "../src/abis";
import { buildRepayBundle, type Call, type SignedAuthorization } from "../src/bundles";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { toAssetsUp } from "../src/math";
import { planRepay, planRepayClose } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot, UserPosition } from "../src/reads";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const SYRUP = getAddress("0x0100000000000000000000000000000000000001");
const ADAPTER = getAddress("0xa0000000000000000000000000000000000000a0");
const MORPHO = getAddress("0xb0000000000000000000000000000000000000b0");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const USER = getAddress("0xd0000000000000000000000000000000000000d0");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const NOW = 1_790_000_000n;

const market: SkateMarket = {
  symbol: "syrupUSDG",
  id: `0x${"22".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: SYRUP, oracle: ZERO, irm: ZERO, lltv: 915000000000000000n },
  collateral: { address: SYRUP, symbol: "syrupUSDG", decimals: 6, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(SYRUP, USDG, 800, 5, ZERO),
  vault: false,
};

const deployment = {
  chainId: 31337,
  deployedAtBlock: 1,
  morpho: MORPHO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ADAPTER,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: null,
  previousAccounts: null,
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
} satisfies SkateDeployment;

// Borrow shares are worth a little more than 1e6 each, as after some accrued interest.
const state = {
  totalSupplyAssets: 100_000_000n * 10n ** 6n,
  totalSupplyShares: 100_000_000n * 10n ** 12n,
  totalBorrowAssets: 50_250_000n * 10n ** 6n,
  totalBorrowShares: 50_000_000n * 10n ** 12n,
  lastUpdate: NOW,
  fee: 0n,
};

const snap: MarketSnapshot = {
  market,
  timestamp: NOW,
  state,
  borrowRatePerSecond: 0n,
  borrowApy: 0.042,
  supplyApy: 0,
  utilization: 0.5,
  liquidity: 0n,
  oraclePrice: usdToOraclePrice(market, 1.0145),
  priceUsd: 1.0145,
  priceUpdatedAt: Number(NOW),
  // The repay ignores the price entirely, stale or not.
  priceStale: true,
  openCheck: null,
  guard: null,
  swapFeeBps: 8,
  // A pool 5% below the rate would refuse a swap close; the repay doesn't care.
  poolPrice: usdToOraclePrice(market, 0.96),
  poolDeviationBps: 537,
  tradeFeeBps: 0,
  trims: null,
};

/** A 5x loop: 4,925 syrupUSDG against ~4,000 USDG of debt. */
const borrowShares = 3_980n * 10n ** 12n;
const position: UserPosition = {
  collateral: 4_925n * 10n ** 6n,
  borrowShares,
  debt: toAssetsUp(borrowShares, state.totalBorrowAssets, state.totalBorrowShares),
};

const decode = (c: Call) => decodeFunctionData({ abi: generalAdapter1Abi, data: c.data });
const ctx = { deployment, market, user: USER };

describe("planRepayClose", () => {
  it("pulls the debt plus a 5 bps interest buffer and returns every unit of collateral", () => {
    const p = planRepayClose({ snap, position });
    expect(p.closes).toBe(true);
    expect(p.returned).toBe(position.collateral);
    expect(p.args.pull).toBe((position.debt * 10_005n + 9_999n) / 10_000n);
    expect(p.args.pull).toBeGreaterThan(position.debt);
    expect(p.args.repayShares).toBe(maxUint256);
    expect(p.args.withdrawCollateral).toBe(maxUint256);
    expect(p.preview.collateral).toBe(0n);
    expect(p.preview.debt).toBe(0n);
    expect(p.preview.swapCost).toBe(0n);
    expect(p.preview.worstCaseSwapCost).toBe(0n);
  });

  it("only withdraws when there's no debt", () => {
    const p = planRepayClose({ snap, position: { collateral: 10n ** 6n, borrowShares: 0n, debt: 0n } });
    expect(p.args.pull).toBe(0n);
    expect(p.args.repayShares).toBe(0n);
    expect(p.args.withdrawCollateral).toBe(maxUint256);
  });

  it("refuses an empty position", () => {
    expect(() => planRepayClose({ snap, position: { collateral: 0n, borrowShares: 0n, debt: 0n } })).toThrow(/No position/);
  });
});

describe("buildRepayBundle", () => {
  it("pulls USDG, repays every share, withdraws all collateral and sweeps the rest, with no swap", () => {
    const p = planRepayClose({ snap, position });
    const bundle = buildRepayBundle(ctx, p.args);
    expect(bundle.map((c) => c.to)).toEqual([ADAPTER, ADAPTER, ADAPTER, ADAPTER]);
    expect(bundle.some((c) => c.to === ROUTER)).toBe(false);

    const [pull, repay, withdraw, sweep] = bundle.map(decode);
    expect(pull).toMatchObject({ functionName: "erc20TransferFrom", args: [USDG, ADAPTER, p.args.pull] });
    expect(repay?.functionName).toBe("morphoRepay");
    // assets 0, shares max (the whole balance at execution), no share-price cap, on the user's behalf, no callback.
    expect(repay?.args.slice(1)).toEqual([0n, maxUint256, maxUint256, USER, "0x"]);
    expect(withdraw).toMatchObject({ functionName: "morphoWithdrawCollateral", args: [market.params, maxUint256, USER] });
    expect(sweep).toMatchObject({ functionName: "erc20Transfer", args: [USDG, USER, maxUint256] });
    expect(bundle.every((c) => !c.skipRevert && c.value === 0n)).toBe(true);
  });

  it("puts the signed authorization first", () => {
    const authorization: SignedAuthorization = {
      authorization: { authorizer: USER, authorized: ADAPTER, isAuthorized: true, nonce: 0n, deadline: NOW + 3_600n },
      signature: { v: 27, r: `0x${"11".repeat(32)}` as Hex, s: `0x${"22".repeat(32)}` as Hex },
    };
    const bundle = buildRepayBundle(ctx, { ...planRepayClose({ snap, position }).args, authorization });
    expect(bundle).toHaveLength(5);
    expect(bundle[0]!.to).toBe(MORPHO);
    expect(decodeFunctionData({ abi: morphoAbi, data: bundle[0]!.data }).functionName).toBe("setAuthorizationWithSig");
  });

  it("skips the pull and the repay without debt", () => {
    const p = planRepayClose({ snap, position: { collateral: 10n ** 6n, borrowShares: 0n, debt: 0n } });
    expect(buildRepayBundle(ctx, p.args).map((c) => decode(c).functionName)).toEqual(["morphoWithdrawCollateral", "erc20Transfer"]);
  });

  it("refuses to repay without pulling USDG, or to do nothing", () => {
    expect(() => buildRepayBundle(ctx, { pull: 0n, repayShares: maxUint256, withdrawCollateral: 0n })).toThrow(/pulls no USDG/);
    expect(() => buildRepayBundle(ctx, { pull: 0n, repayShares: 0n, withdrawCollateral: 0n })).toThrow(/Nothing/);
  });
});

describe("planRepay (partial)", () => {
  it("burns shares worth a little under the USDG pulled and keeps the collateral, so leverage drops", () => {
    const repayAssets = 1_000n * 10n ** 6n;
    const p = planRepay({ snap, position, repayAssets });
    expect(p.closes).toBe(false);
    expect(p.returned).toBe(0n);
    expect(p.args.pull).toBe(repayAssets);
    expect(p.args.withdrawCollateral).toBe(0n);
    // What the shares cost at the snapshot stays within what's pulled.
    const owed = toAssetsUp(p.args.repayShares, state.totalBorrowAssets, state.totalBorrowShares);
    expect(owed).toBeLessThanOrEqual(repayAssets);
    expect(owed).toBeGreaterThan((repayAssets * 9_990n) / 10_000n);
    expect(p.preview.collateral).toBe(position.collateral);
    expect(p.preview.debt).toBeLessThan(position.debt);
    expect(p.preview.metrics.leverage).toBeLessThan(4);
    expect(buildRepayBundle(ctx, p.args).map((c) => decode(c).functionName)).toEqual(["erc20TransferFrom", "morphoRepay", "erc20Transfer"]);
  });

  it("clears the whole debt when asked for more than it, pulling only the debt plus the buffer", () => {
    const p = planRepay({ snap, position, repayAssets: 10_000n * 10n ** 6n });
    expect(p.args.repayShares).toBe(maxUint256);
    expect(p.args.pull).toBe((position.debt * 10_005n + 9_999n) / 10_000n);
    expect(p.preview.debt).toBe(0n);
    expect(p.preview.metrics.leverage).toBe(1);
  });

  it("refuses nothing to repay, or no debt", () => {
    expect(() => planRepay({ snap, position, repayAssets: 0n })).toThrow(/Nothing to repay/);
    expect(() => planRepay({ snap, position: { ...position, borrowShares: 0n, debt: 0n }, repayAssets: 1n })).toThrow(/No debt/);
  });
});
