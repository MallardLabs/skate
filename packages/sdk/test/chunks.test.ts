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

describe("planChunks inputs (A:H657)", () => {
  const plan = (o: object) =>
    planChunks({ snap, position, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter: poolQuoter(1_000_000), ...o });

  it("refuses the bps and deadline values planIncrease refuses", async () => {
    for (const bad of [
      { slippageBps: -50 },
      { slippageBps: 12_000 },
      { slippageBps: 2.5 },
      { maxOracleDeviationBps: -100 },
      { maxEquityLossBps: 2 ** 31 },
      { tradeFeeBps: 101 },
      { deadlineSeconds: -600 },
      { deadlineSeconds: 0 },
      { deadlineSeconds: 1.5 },
    ]) {
      await expect(plan(bad), JSON.stringify(bad)).rejects.toThrow(/^Invalid/);
    }
  });

  it("still plans with good ones", async () => {
    expect(await plan({ slippageBps: 50, maxOracleDeviationBps: 120, deadlineSeconds: 300, tradeFeeBps: 10 })).not.toBeNull();
  });
});

describe("first chunk against the market's minimum (B:I-2)", () => {
  // An order sized so the cap is exactly n chunks of minChunk: the first chunk took the floor of each share of the
  // order, which could leave it 1 raw unit under the minimum (checkOrder refuses that with BadOrder).
  const P = usdToOraclePrice(market, 180);
  const at = (minChunk: bigint) =>
    ({ ...snap, oraclePrice: P, guard: { maxAge: [0, 0, 0, 0], maxPremiumBps: 300, minChunk, poolId: `0x${"0".repeat(64)}` } }) as MarketSnapshot;
  const impactQuoter: Quoter = {
    quote: async (_p, _t, amountIn) => (((amountIn * 9995n * 10_000n) / (10_000n * (10_000n + amountIn / 10_000_000n))) * 10n ** 36n) / P,
    quoteIn: async () => 0n,
  };

  it("never lands under the minimum, and leaves the later chunks at least the minimum on average", async () => {
    let tried = 0;
    for (let addU = 1_000_000_001n; addU < 1_000_000_001n + 800n; addU += 2n) {
      const base = await planChunks({ snap: at(1n), position, addLoan: addU, targetLeverage: 2, quoter: impactQuoter, tradeFeeBps: 10 });
      if (!base) continue;
      const totalGross = base.totalIn + base.skateFee;
      for (let n = 2n; n <= 6n; n++) {
        if (totalGross % n !== 0n) continue;
        const minChunk = totalGross / n;
        const p = await planChunks({ snap: at(minChunk), position, addLoan: addU, targetLeverage: 2, quoter: impactQuoter, tradeFeeBps: 10 }).catch(() => null);
        if (!p) continue;
        tried++;
        expect(p.first.equityLoan + p.first.borrowAssets, `addU ${addU}, ${p.chunks} chunks`).toBeGreaterThanOrEqual(minChunk);
        expect((p.rest.depositLoan + p.rest.borrowAssets) / BigInt(p.rest.chunks)).toBeGreaterThanOrEqual(minChunk);
      }
    }
    expect(tried).toBeGreaterThan(10);
  });
});

describe("chunked opens land at the chosen leverage (2026-10-29 S-07)", () => {
  // A pool at the oracle less a 30 bp fee and no impact: what goes in must be the value bought over (1 − fee).
  const fee30 = { ...snap, swapFeeBps: 30 } as MarketSnapshot;
  const feeOnly: Quoter = {
    quote: async (_p, _t, amountIn) => (amountIn * 9_970n * 10n ** 36n) / 10_000n / oraclePrice,
    quoteIn: async () => {
      throw new Error("unused");
    },
  };

  it("swaps enough that 3x lands on 3x, and the order's ceiling stays where the account accepts it", async () => {
    const plan = (await planChunks({ snap: fee30, position, addLoan: 10_000n * 10n ** 6n, targetLeverage: 3, quoter: feeOnly }))!;
    // Sized on the value delivered (the old totalIn), it landed at 2.991x.
    expect(plan.preview.metrics.leverage).toBeCloseTo(3, 3);
    // In: I = (L·eq − V0) / (1 − f + L·f), all 10k of equity swapped too.
    expect(Number(plan.totalIn) / 1e6).toBeCloseTo(30_000 / (1 - 0.003 + 3 * 0.003), 0);

    // SkateAccountFactory.checkOrderFits, with the first chunk on its minimum and every later chunk at the worst price
    // its tolerance allows: under the order's ceiling, and the ceiling under the liquidation line.
    const value = (c: bigint) => (c * oraclePrice) / 10n ** 36n;
    const firstValue = value(plan.first.minCollateralOut);
    const spend = plan.rest.depositLoan + plan.rest.borrowAssets;
    const bought = (spend * BigInt(10_000 - plan.rest.maxOracleDeviationBps)) / 10_000n;
    const debt = plan.first.borrowAssets + plan.rest.borrowAssets;
    expect(debt * 10n ** 18n).toBeLessThanOrEqual((firstValue + bought) * plan.rest.maxLtv);
    expect(plan.rest.maxLtv).toBeLessThan(market.params.lltv);
  });
});
