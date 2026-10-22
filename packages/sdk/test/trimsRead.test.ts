/**
 * Trims read for anything that leads to a signature: only the deployment's pinned trim contract is trusted, a failed
 * read is "unknown" (not "none"), and chunk orders refuse to plan on unknown trims (A:F-13, B:M-6, A:H659, A:H658,
 * B:L-5).
 */
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { planChunks } from "../src/chunks";
import { toRawDeployment } from "../scripts/deployments-lib.mjs";
import { getDeployment, getMarket, toMarket, type RawMarket, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { usdToOraclePrice } from "../src/position";
import { readMarketSnapshot, type MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";
import { stubClient } from "./stubClient";

const d = getDeployment(46630);
const nvda = getMarket(d, "NVDA");
const PINNED = nvda.preLiquidation!;
const FOREIGN = getAddress("0xa77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5");
const params = {
  preLltv: 740_000_000_000_000_000n,
  preLCF1: 50_000_000_000_000_000n,
  preLCF2: 200_000_000_000_000_000n,
  preLIF1: 1_010_000_000_000_000_000n,
  preLIF2: 1_020_000_000_000_000_000n,
  preLiquidationOracle: nvda.params.oracle,
};

describe("reading trims", () => {
  it("pins every testnet market's trim contract", () => {
    for (const m of d.markets) expect(m.preLiquidation, m.symbol).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(PINNED).toBe(getAddress("0x3cAB79026623bf1d225c1826177ED1F7C15c62b7"));
  });

  it("reads the pinned contract when the factory names it", async () => {
    const { client } = stubClient({ trimmerFor: PINNED, preLiquidationParams: params });
    const snap = await readMarketSnapshot(client, d, nvda);
    expect(snap.trims).toMatchObject({ address: PINNED, preLltv: params.preLltv });
    expect(snap.trimsUnknown).toBe(false);
  });

  it("says none when the factory lists none on a market with no pin", async () => {
    const unpinned: SkateMarket = { ...nvda, preLiquidation: null };
    const { client } = stubClient();
    const snap = await readMarketSnapshot(client, { ...d, markets: [unpinned] } as SkateDeployment, unpinned);
    expect(snap.trims).toBeNull();
    expect(snap.trimsUnknown).toBe(false);
  });

  it("calls a zero answer unknown on a market that pins trims", async () => {
    // An RPC that answers zero would otherwise hide the trims, and chunk ceilings would rise into the trim band.
    const { client, calls } = stubClient();
    const snap = await readMarketSnapshot(client, d, nvda);
    expect(snap.trims).toBeNull();
    expect(snap.trimsUnknown).toBe(true);
    expect(calls.some((c) => c.functionName === "preLiquidationParams")).toBe(false);
  });

  it("reads a zero pin as no pin", async () => {
    // The deploy scripts write the factory's answer, the zero address for a market without trims.
    const raw = { preLiquidation: "0x0000000000000000000000000000000000000000" } as RawMarket;
    const file = { markets: { NVDA: { ...raw, symbol: "NVDA", lltv: "1", poolFee: 500 } } };
    expect(toRawDeployment("46630.json", file).markets[0]!.preLiquidation).toBeNull();
    const zeroPin = toMarket({ usdg: nvda.loan.address, usdgFeed: nvda.loan.feed, adaptiveCurveIrm: nvda.params.irm }, {
      ...raw,
      symbol: "NVDA",
      id: nvda.id,
      collateralToken: nvda.collateral.address,
      collateralDecimals: 18,
      feed: nvda.collateral.feed,
      oracle: nvda.params.oracle,
      lltv: String(nvda.params.lltv),
      poolFee: 500,
      poolTickSpacing: 10,
      poolHooks: nvda.pool.hooks,
    });
    expect(zeroPin.preLiquidation).toBeNull();
    const { client } = stubClient();
    const snap = await readMarketSnapshot(client, { ...d, markets: [zeroPin] } as SkateDeployment, zeroPin);
    expect(snap.trims).toBeNull();
    expect(snap.trimsUnknown).toBe(false);
  });

  it("trusts no other contract the RPC names", async () => {
    const { client, calls } = stubClient({ trimmerFor: FOREIGN, preLiquidationParams: params });
    const snap = await readMarketSnapshot(client, d, nvda);
    expect(snap.trims).toBeNull();
    expect(snap.trimsUnknown).toBe(true);
    expect(calls.some((c) => c.address === FOREIGN)).toBe(false);
  });

  it("calls a failed read unknown, with no fallback to the raw listing", async () => {
    const { client, calls } = stubClient({
      trimmerFor: () => {
        throw new Error("rpc down");
      },
      preLiquidationOf: FOREIGN,
      preLiquidationParams: params,
    });
    const snap = await readMarketSnapshot(client, d, nvda);
    expect(snap.trims).toBeNull();
    expect(snap.trimsUnknown).toBe(true);
    expect(calls.some((c) => c.functionName === "preLiquidationOf")).toBe(false);
  });

  it("trusts nothing on a market with no pin", async () => {
    const unpinned: SkateMarket = { ...nvda, preLiquidation: null };
    const { client } = stubClient({ trimmerFor: PINNED, preLiquidationParams: params });
    const snap = await readMarketSnapshot(client, { ...d, markets: [unpinned] } as SkateDeployment, unpinned);
    expect(snap.trimsUnknown).toBe(true);
  });
});

describe("chunk orders and the trim line", () => {
  // NVDA at $180, LLTV 77%, trims from 74%: at 3.6x the order's ceiling must stay under 74% (A:H658's case).
  const oraclePrice = usdToOraclePrice(nvda, 180);
  const trims = { address: PINNED, ...params };
  const snap = (over: Partial<MarketSnapshot>) =>
    ({
      market: nvda,
      timestamp: 1_790_000_000n,
      oraclePrice,
      swapFeeBps: 5,
      priceUpdatedAt: 1_790_000_000,
      priceStale: false,
      openCheck: "ok",
      guard: { maxAge: [86_400, 0, 0, 0], maxPremiumBps: 300, minChunk: 1_000_000_000n, poolId: `0x${"00".repeat(32)}` },
      state: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n, lastUpdate: 0n, fee: 0n },
      ...over,
    }) as unknown as MarketSnapshot;
  // A deep pool with some impact, so a big open wants chunks.
  const quoter: Quoter = {
    async quote(_p, _t, amountIn) {
      const usd = Number(amountIn) / 1e6;
      const out = (usd * (1 - 0.0005)) / 180 / (1 + usd / 5_000_000);
      return BigInt(Math.floor(out * 1e18));
    },
    async quoteIn() {
      throw new Error("unused");
    },
  };
  const plan = (s: MarketSnapshot) =>
    planChunks({ snap: s, position: { collateral: 0n, borrowShares: 0n, debt: 0n }, addLoan: 100_000n * 10n ** 6n, targetLeverage: 3.6, quoter, tradeFeeBps: 10 });

  it("keeps the ceiling under the trim line", async () => {
    const p = (await plan(snap({ trims, trimsUnknown: false })))!;
    expect(p.rest.maxLtv).toBeLessThan(params.preLltv);
  });

  it("refuses to plan when the trims couldn't be read", async () => {
    await expect(plan(snap({ trims: null, trimsUnknown: true }))).rejects.toThrow(/trims/);
  });
});
