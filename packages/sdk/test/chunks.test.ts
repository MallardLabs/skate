/**
 * Chunk planning: how many chunks, what they save over one trade (assuming the pool recovers in between), and when one
 * trade is too big to be allowed at all.
 */
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbiV8 } from "../src/abis";
import type { AccountHolder } from "../src/account";
import { accountOpenChunkedTx, MAX_CHUNKS, nextChunk, planChunks } from "../src/chunks";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");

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
const oraclePrice = usdToOraclePrice(market, PRICE);
const snap = {
  market,
  timestamp: 1_790_000_000n,
  oraclePrice,
  swapFeeBps: 5,
  state: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n, lastUpdate: 0n, fee: 0n },
} as unknown as MarketSnapshot;

/** A full-range pool with `depthUsd` of USDG a side: impact grows with size, the fee is 5 bps. */
function poolQuoter(depthUsd: number): Quoter {
  return {
    async quote(_pool, _tokenIn, amountIn) {
      const usd = Number(amountIn) / 1e6;
      const afterFee = usd * (1 - 0.0005);
      const nvdaReserve = depthUsd / PRICE;
      const out = (nvdaReserve * afterFee) / (depthUsd + afterFee);
      return BigInt(Math.floor(out * 1e18));
    },
    async quoteIn() {
      throw new Error("unused");
    },
  };
}

const position = { collateral: 0n, borrowShares: 0n, debt: 0n };

describe("planChunks", () => {
  it("splits a large open, saves on impact, and keeps every chunk near the target", async () => {
    const plan = (await planChunks({ snap, position, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(1_000_000) }))!;
    expect(plan.chunks).toBeGreaterThan(2);
    expect(plan.chunkDeviationBps).toBeLessThan(plan.singleDeviationBps);
    expect(plan.saving).toBeGreaterThan(0n);
    expect(plan.offer).toBe(true);
    // The first chunk and the rest add up to the whole order.
    expect(plan.first.equityLoan + plan.rest.depositLoan).toBe(30_000n * 10n ** 6n);
    expect(plan.first.borrowAssets + plan.rest.borrowAssets + 30_000n * 10n ** 6n).toBe(plan.totalIn);
    expect(plan.rest.chunks).toBe(plan.chunks - 1);
    // About 3x: 90k of NVDA on 30k.
    expect(Number(plan.totalIn) / 1e6).toBeCloseTo(89_900, -2);
  });

  it("doesn't offer chunks for a small trade", async () => {
    const plan = (await planChunks({ snap, position, addLoan: 100n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(20_000_000) }))!;
    expect(plan.offer).toBe(false);
  });

  it("offers only chunks when one trade is too big for the pool", async () => {
    const plan = (await planChunks({ snap, position, addLoan: 400_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(20_000_000) }))!;
    expect(plan.singleRefused).toBe(true);
    expect(plan.offer).toBe(true);
    expect(plan.chunks).toBeLessThanOrEqual(MAX_CHUNKS);
    expect(plan.chunkDeviationBps).toBeLessThanOrEqual(150);
  });

  it("gives the keeper a tighter limit than the owner", async () => {
    const plan = (await planChunks({ snap, position, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(1_000_000) }))!;
    expect(plan.rest.maxOracleDeviationBps).toBeLessThanOrEqual(150);
    expect(plan.rest.maxOracleDeviationBps).toBeLessThan(plan.firstMaxLossBps);
  });

  it("encodes the owner's transaction and splits fills like the contract", async () => {
    const plan = (await planChunks({ snap, position, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(1_000_000) }))!;
    const account: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true };
    const tx = accountOpenChunkedTx({ deployment, market, account }, plan);
    expect(tx.to).toBe(ACCOUNT);
    expect(decodeFunctionData({ abi: accountAbiV8, data: tx.data }).functionName).toBe("openChunked");

    expect(nextChunk({ loanLeft: 9n, borrowLeft: 18n, chunksLeft: 3 })).toEqual({ loanIn: 3n, borrow: 6n });
    expect(nextChunk({ loanLeft: 7n, borrowLeft: 5n, chunksLeft: 1 })).toEqual({ loanIn: 7n, borrow: 5n });
  });
});
