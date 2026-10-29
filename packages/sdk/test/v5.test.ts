/**
 * Account v5 behavior the SDK plans for: the factory's on-chain price guard decides when a position may grow, chunk
 * orders carry an LTV ceiling and respect the market's minimum chunk, a full repay covers the fee the account now adds
 * to the debt first, and swap tolerances stay within what the account accepts.
 */
import { getAddress, maxUint256 } from "viem";
import { describe, expect, it } from "vitest";
import { accountOpenTx, accountReduceTx, type AccountContext } from "../src/account";
import { CHUNK_LTV_HEADROOM, CHUNK_LTV_MARGIN, CHUNK_LTV_MIN_HEADROOM, MIN_FILL_TOLERANCE_BPS, planChunks } from "../src/chunks";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { planIncrease, planRepay } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import { StalePriceError, type Quoter } from "../src/swap";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const WAD = 10n ** 18n;

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770000000000000000n },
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
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: ZERO, implementation: ZERO, version: 8 },
  previousAccounts: null,
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
};

const PRICE = 200; // USDG per NVDA
const NOW = 1_790_000_000n;
const oraclePrice = usdToOraclePrice(market, PRICE);
const snapshot = (over: Partial<MarketSnapshot> = {}): MarketSnapshot =>
  ({
    market,
    timestamp: NOW,
    oraclePrice,
    swapFeeBps: 5,
    priceUpdatedAt: Number(NOW) - 60,
    priceStale: false,
    openCheck: "ok",
    guard: null,
    trims: null,
    tradeFeeBps: 1_000,
    state: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n, lastUpdate: 0n, fee: 0n },
    ...over,
  }) as unknown as MarketSnapshot;

/** A full-range pool with `depthUsd` of USDG a side: impact grows with size, the fee is 5 bps. */
function poolQuoter(depthUsd: number): Quoter {
  const nvdaReserve = depthUsd / PRICE;
  return {
    async quote(_pool, _tokenIn, amountIn) {
      const afterFee = (Number(amountIn) / 1e6) * (1 - 0.0005);
      return BigInt(Math.floor(((nvdaReserve * afterFee) / (depthUsd + afterFee)) * 1e18));
    },
    async quoteIn(_pool, _tokenIn, amountOut) {
      const out = Number(amountOut) / 1e18;
      const usd = (depthUsd * out) / (nvdaReserve - out) / (1 - 0.0005);
      return BigInt(Math.ceil(usd * 1e6));
    },
  };
}

const empty = { collateral: 0n, borrowShares: 0n, debt: 0n };
const quoter = poolQuoter(10_000_000);
const open = (snap: MarketSnapshot) =>
  planIncrease({ snap, position: empty, addCollateral: 10n * WAD, targetLeverage: 2, quoter });

describe("the factory's price guard decides when a position may grow", () => {
  it("opens on a price past its heartbeat when the guard accepts it (a stock over a weekend)", async () => {
    const snap = snapshot({ priceUpdatedAt: Number(NOW) - 40 * 3600, priceStale: true, openCheck: "ok" });
    await expect(open(snap)).resolves.toBeTruthy();
  });

  it("refuses when the guard finds a feed past its max age", async () => {
    const snap = snapshot({ priceUpdatedAt: Number(NOW) - 30 * 3600, priceStale: true, openCheck: "stale" });
    const err = await open(snap).catch((e) => e);
    expect(err).toBeInstanceOf(StalePriceError);
    expect((err as StalePriceError).reason).toBe("stale");
  });

  it("refuses while the issuer has paused the price, even if it's fresh", async () => {
    const err = await open(snapshot({ openCheck: "paused" })).catch((e) => e);
    expect(err).toBeInstanceOf(StalePriceError);
    expect((err as StalePriceError).reason).toBe("paused");
    expect((err as Error).message).toMatch(/paused by its issuer/);
  });

  it("refuses on a delisted market", async () => {
    await expect(open(snapshot({ openCheck: "unlisted" }))).rejects.toThrow(/isn't open for new positions/);
  });

  it("falls back to priceStale without a guard", async () => {
    await expect(open(snapshot({ openCheck: null, priceStale: true }))).rejects.toBeInstanceOf(StalePriceError);
    await expect(open(snapshot({ openCheck: null, priceStale: false }))).resolves.toBeTruthy();
  });
});

describe("chunk orders", () => {
  it("carry an LTV ceiling a little above where the plan lands, clear of the trim line", async () => {
    const trims = { address: ZERO, preLltv: 740000000000000000n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
    const plan = (await planChunks({ snap: snapshot({ trims }), position: empty, addLoan: 300_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(1_000_000) }))!;
    const landing = BigInt(Math.ceil(plan.preview.metrics.ltv * 1e6)) * 10n ** 12n;
    // At least the minimum room above the landing (v8 measures it from the worst fill the order allows, at or above
    // the landing), at most the headroom above that, and clear of the trim line.
    expect(plan.rest.maxLtv).toBeGreaterThanOrEqual(landing + CHUNK_LTV_MIN_HEADROOM);
    expect(plan.rest.maxLtv).toBeLessThanOrEqual(landing + CHUNK_LTV_HEADROOM + 2n * 10n ** 16n);
    expect(plan.rest.maxLtv).toBeLessThanOrEqual(trims.preLltv - CHUNK_LTV_MARGIN);
    expect(plan.rest.maxOracleDeviationBps).toBeGreaterThanOrEqual(MIN_FILL_TOLERANCE_BPS);
  });


  it("never splits finer than the market's minimum chunk", async () => {
    const guard = { maxAge: [0, 0, 0, 0] as const, maxPremiumBps: 0, minChunk: 100_000n * 10n ** 6n, poolId: `0x${"0".repeat(64)}` as const };
    const plan = (await planChunks({ snap: snapshot({ guard }), position: empty, addLoan: 300_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(10_000_000) }))!;
    expect(plan.chunks).toBeLessThanOrEqual(9); // ~900k swapped in all
    expect((plan.rest.depositLoan + plan.rest.borrowAssets) / BigInt(plan.rest.chunks)).toBeGreaterThanOrEqual(guard.minChunk);
  });

  it("isn't offered for an order too small for two chunks of the minimum", async () => {
    const guard = { maxAge: [0, 0, 0, 0] as const, maxPremiumBps: 0, minChunk: 1_000_000n * 10n ** 6n, poolId: `0x${"0".repeat(64)}` as const };
    const plan = await planChunks({ snap: snapshot({ guard }), position: empty, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(1_000_000) });
    expect(plan).toBeNull();
  });
});

describe("repaying everything from the wallet", () => {
  it("pulls the debt with its accrual buffer and burns every share (repaying is free)", () => {
    const position = { collateral: 10n * WAD, borrowShares: 10n ** 12n, debt: 1_000n * 10n ** 6n };
    const plan = planRepay({ snap: snapshot(), position, repayAssets: position.debt });
    expect(plan.args.pull).toBe((position.debt * 10_005n + 9_999n) / 10_000n);
    expect(plan.args.repayShares).toBe(maxUint256);
  });
});

describe("swap tolerances stay within what the account accepts", () => {
  const ctx: AccountContext = { deployment, market, account: { kind: "account", address: ACCOUNT, deployed: true } };
  const openArgs = { equityCollateral: WAD, equityLoan: 0n, borrowAssets: 100n * 10n ** 6n, minCollateralOut: WAD / 2n, minPriceX36: 1n, deadline: NOW + 600n, routeIn: 100n * 10n ** 6n };
  const reduceArgs = { repayShares: 1n, collateralToSell: WAD, minLoanOut: 1n, minPriceX36: 1n, deadline: NOW + 600n, withdrawRest: false };

  it("buys at most 5% under the oracle", () => {
    expect(() => accountOpenTx(ctx, openArgs, 500)).not.toThrow();
    expect(() => accountOpenTx(ctx, openArgs, 501)).toThrow(/Invalid oracle tolerance/);
  });

  it("sells at most 20% under it", () => {
    expect(() => accountReduceTx(ctx, reduceArgs, 2_000)).not.toThrow();
    expect(() => accountReduceTx(ctx, reduceArgs, 2_001)).toThrow(/Invalid oracle tolerance/);
  });
});
