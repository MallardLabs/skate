/**
 * skate9's fee on each trade (account v7): the planners size every action so the account's fee, taken in the same
 * transaction, never falls short (SkateAccount._buy, _chargeSale, _withdraw).
 */
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbiV8 } from "../src/abis";
import { accountMigrateTx, accountOpenTx, accountSupplyCollateralTx, type AccountHolder } from "../src/account";
import { applyFees, type ActivityItem } from "../src/activity";
import { accountOpenChunkedTx, nextChunkSwapIn, planChunks } from "../src/chunks";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { collateralValue } from "../src/math";
import { grossOfTradeFee, planClose, planDecrease, planIncrease, planRepay, planRepayClose, saleFee, tradeFee } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";

const USDG = "0x5000000000000000000000000000000000000005" as const;
const NVDA = "0x0100000000000000000000000000000000000001" as const;
const ZERO = "0x0000000000000000000000000000000000000000" as const;
const NOW = 1_790_000_000n;
const PRICE = 180;

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770000000000000000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const deployment: SkateDeployment = {
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ZERO,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: getAddress("0x8876789976dEcBfCbBbe364623C63652db8C0904") },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: getAddress("0x35B185994F5Eb7892E8dd8f30C863bA21691f2f5"), implementation: ZERO, version: 8 },
  previousAccounts: null,
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
};
const deployed: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true };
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
  swapFeeBps: 5,
  tradeFeeBps: 10,
  trims: null,
} as unknown as MarketSnapshot;

/** A constant-product pool with `depthUsd` of USDG a side and a 5 bps fee, either way. */
const pool = (depthUsd: number): Quoter => {
  const reserve = depthUsd / PRICE;
  const usdgIn = (t: string) => t.toLowerCase() === USDG.toLowerCase();
  return {
    quote: async (_p, tokenIn, amountIn) => {
      if (usdgIn(tokenIn)) {
        const usd = (Number(amountIn) / 1e6) * (1 - 0.0005);
        return BigInt(Math.floor(((reserve * usd) / (depthUsd + usd)) * 1e18));
      }
      const n = (Number(amountIn) / 1e18) * (1 - 0.0005);
      return BigInt(Math.floor(((depthUsd * n) / (reserve + n)) * 1e6));
    },
    quoteIn: async (_p, tokenIn, amountOut) => {
      if (usdgIn(tokenIn)) {
        const out = Number(amountOut) / 1e18;
        return BigInt(Math.ceil(((depthUsd * out) / (reserve - out) / (1 - 0.0005)) * 1e6));
      }
      const out = Number(amountOut) / 1e6;
      return BigInt(Math.ceil(((reserve * out) / (depthUsd - out) / (1 - 0.0005)) * 1e18));
    },
  };
};
const quoter = pool(50_000_000);
const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };
const usdg = (n: number) => BigInt(n) * 10n ** 6n;
// $30,000 of NVDA against $20,000 of debt: 3x.
const held = { collateral: (30_000n * 10n ** 18n) / 180n, debt: usdg(20_000), borrowShares: usdg(20_000) * 10n ** 6n };

describe("the fee math", () => {
  it("charges a sale on the proceeds or the oracle value sold, whichever is more", () => {
    expect(saleFee(usdg(1_000), usdg(990), 10)).toBe(usdg(1));
    expect(saleFee(usdg(500), usdg(1_000), 10)).toBe(usdg(1));
  });

  it("rounds down, as the account does", () => {
    expect(tradeFee(usdg(1_000), 10)).toBe(usdg(1));
    expect(tradeFee(999n, 10)).toBe(0n);
  });

  it("grosses up so exactly enough is left to swap", () => {
    for (const net of [1n, 999n, 10_000n, usdg(1_234), usdg(9_999_999) + 7n]) {
      for (const bps of [1, 5, 10, 100]) {
        const g = grossOfTradeFee(net, bps);
        expect(g - tradeFee(g, bps)).toBeGreaterThanOrEqual(net);
        expect(g - 1n - tradeFee(g - 1n, bps)).toBeLessThan(net);
      }
    }
    expect(grossOfTradeFee(usdg(5), 0)).toBe(usdg(5));
  });
});

describe("opening", () => {
  it("borrows the fee on top, so the swap and the size are what the user picked", async () => {
    const base = { snap, position: empty, addLoan: usdg(10_000), targetLeverage: 3, quoter };
    const free = await planIncrease(base);
    const paid = await planIncrease({ ...base, tradeFeeBps: 10 });
    const amountIn = paid.args.borrowAssets + paid.args.equityLoan;
    expect(paid.preview.skateFee).toBe(tradeFee(amountIn, 10));
    expect(free.preview.skateFee).toBeUndefined();
    // The swap gets what it got without a fee; the fee joins the debt.
    expect(amountIn - paid.preview.skateFee!).toBeGreaterThanOrEqual(free.args.borrowAssets + free.args.equityLoan);
    expect(paid.args.minCollateralOut).toBe(free.args.minCollateralOut);
    expect(paid.preview.debt - free.preview.debt).toBeGreaterThanOrEqual(paid.preview.skateFee!);
    // About leverage x fee higher: 3 x 0.1% of 3x.
    expect(paid.preview.metrics.leverage - free.preview.metrics.leverage).toBeGreaterThan(0.005);
    expect(paid.preview.metrics.leverage - free.preview.metrics.leverage).toBeLessThan(0.012);
  });

  it("splits into chunks that each pay their share, and borrows it all on top", async () => {
    const big = pool(2_000_000);
    const free = (await planChunks({ snap, position: empty, addLoan: usdg(200_000), targetLeverage: 3, quoter: big }))!;
    const paid = (await planChunks({ snap, position: empty, addLoan: usdg(200_000), targetLeverage: 3, quoter: big, tradeFeeBps: 10 }))!;
    expect(paid.totalIn).toBe(free.totalIn);
    const borrowed = paid.first.borrowAssets + paid.rest.borrowAssets;
    expect(borrowed - (free.first.borrowAssets + free.rest.borrowAssets)).toBe(paid.skateFee);
    expect(paid.skateFee).toBe(grossOfTradeFee(paid.totalIn, 10) - paid.totalIn);
    const order = { loanLeft: paid.rest.depositLoan, borrowLeft: paid.rest.borrowAssets, chunksLeft: paid.rest.chunks };
    const gross = order.loanLeft / BigInt(order.chunksLeft) + order.borrowLeft / BigInt(order.chunksLeft);
    expect(nextChunkSwapIn(order, 10)).toBe(gross - tradeFee(gross, 10));
  });
});

describe("fee caps (account v8)", () => {
  const big = pool(2_000_000);

  it("an open caps the fee at the one it was sized with", async () => {
    const plan = await planIncrease({ snap, position: empty, addLoan: usdg(1_000), targetLeverage: 3, quoter, tradeFeeBps: 10 });
    expect(plan.args.maxFeeBps).toBe(10);
    const tx = accountOpenTx({ deployment, market, account: deployed }, plan.args, plan.preview.maxLossBps);
    const p = decodeFunctionData({ abi: accountAbiV8, data: tx.data }).args![0] as { maxFeeBps: number };
    expect(p.maxFeeBps).toBe(10);
  });

  it("a chunk order's first chunk caps it too", async () => {
    const plan = (await planChunks({ snap, position: empty, addLoan: usdg(200_000), targetLeverage: 3, quoter: big, tradeFeeBps: 10 }))!;
    expect(plan.first.maxFeeBps).toBe(10);
    const tx = accountOpenChunkedTx({ deployment, market, account: deployed }, plan);
    const p = decodeFunctionData({ abi: accountAbiV8, data: tx.data }).args![0] as { maxFeeBps: number };
    expect(p.maxFeeBps).toBe(10);
  });

  it("adding collateral caps nothing: it buys nothing", () => {
    const tx = accountSupplyCollateralTx({ deployment, market, account: deployed }, 10n ** 18n);
    const p = decodeFunctionData({ abi: accountAbiV8, data: tx.data }).args![0] as { maxFeeBps: number };
    expect(p.maxFeeBps).toBe(0);
  });

  it("a wallet move carries its cap", () => {
    const tx = accountMigrateTx({ deployment, market, account: deployed }, ACCOUNT, undefined, undefined, 10);
    const { functionName, args } = decodeFunctionData({ abi: accountAbiV8, data: tx.data });
    expect(functionName).toBe("migrate");
    expect(args![4]).toBe(10);
  });

  it("a fill pays the order's own fee when that's lower than the market's", () => {
    const order = { loanLeft: usdg(30_000), borrowLeft: usdg(60_000), chunksLeft: 3, feeBps: 5 };
    const gross = usdg(10_000) + usdg(20_000);
    expect(nextChunkSwapIn(order, 50)).toBe(gross - tradeFee(gross, 5));
    expect(nextChunkSwapIn(order, 2)).toBe(gross - tradeFee(gross, 2));
  });
});

describe("reducing and closing", () => {
  it("a partial reduce repays a little less, so the proceeds pay the fee", async () => {
    const paid = await planDecrease({ snap, position: held, targetLeverage: 2, quoter, tradeFeeBps: 10 });
    expect(paid.closes).toBe(false);
    const repaidUsdg = held.debt - paid.preview.debt;
    const fair = collateralValue(paid.args.collateralToSell, oraclePrice);
    expect(paid.args.minLoanOut - repaidUsdg).toBeGreaterThanOrEqual(saleFee(paid.args.minLoanOut, fair, 10));
    expect(paid.preview.skateFee).toBeGreaterThan(0n);
    // Sized on both fees, it still lands on the target.
    expect(paid.preview.metrics.leverage).toBeCloseTo(2, 1);
  });

  it("a close to the asset sells enough for the debt and the sale's fee, and previews the fee on the rest", async () => {
    const plan = await planClose({ snap, position: held, receive: "collateral", quoter, tradeFeeBps: 10 });
    const debt = (held.debt * 10_005n + 9_999n) / 10_000n;
    // The account charges the sale's fee on the oracle value sold when that's more than the proceeds.
    const fair = collateralValue(plan.args.collateralToSell, oraclePrice);
    expect(plan.args.minLoanOut - saleFee(plan.args.minLoanOut, fair, 10)).toBeGreaterThanOrEqual(debt);
    const rest = held.collateral - plan.args.collateralToSell;
    const restFee = collateralValue(tradeFee(rest, 10), oraclePrice);
    expect(plan.preview.skateFee!).toBeGreaterThan(restFee);
  });

  it("a close to USDG refuses when the proceeds can't cover the debt and the fee", async () => {
    const tight = { ...held, debt: usdg(29_960), borrowShares: usdg(29_960) * 10n ** 6n };
    await expect(planClose({ snap, position: tight, receive: "loan", quoter, tradeFeeBps: 10, maxOracleDeviationBps: 100 })).rejects.toThrow(
      /no longer covers/,
    );
  });

  it("a repay from the wallet is free; the collateral coming back pays in the asset", () => {
    expect(planRepay({ snap, position: held, repayAssets: usdg(5_000) }).preview.skateFee).toBeUndefined();
    const close = planRepayClose({ snap, position: held, tradeFeeBps: 10 });
    expect(close.returned).toBe(held.collateral - tradeFee(held.collateral, 10));
    expect(close.args.pull).toBe((held.debt * 10_005n + 9_999n) / 10_000n);
  });
});

describe("activity", () => {
  it("puts the account's reported fees on their entries", () => {
    const item = (txHash: `0x${string}`): ActivityItem => ({ kind: "open", txHash, blockNumber: 1n, market, collateralDelta: 1n, debtDelta: 1n, fee: 9n });
    const a = item("0xaa");
    const b = item("0xbb");
    applyFees(
      [a, b],
      [
        { id: market.id, token: USDG, amount: 3n, txHash: "0xaa" },
        { id: market.id, token: NVDA, amount: 4n, txHash: "0xaa" },
      ],
    );
    expect(a.fee).toBe(3n);
    expect(a.feeCollateral).toBe(4n);
    expect(b.fee).toBe(9n);
  });
});
