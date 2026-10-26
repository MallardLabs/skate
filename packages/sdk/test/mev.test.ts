/**
 * Proves the swap bounds are anchored to the oracle, not the (manipulable) pool quote: whatever the pool does before
 * or after planning, any fill the router accepts costs at most `maxLossBps` of the swap vs the oracle value.
 * Covers 6/8/18-decimal collateral, both pool token orders, buys and sells, and every planner.
 */
import { decodeAbiParameters, decodeFunctionData, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { universalRouterAbi } from "../src/abis";
import { buildDeleverageBundle, buildOpenBundle } from "../src/bundles";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { BPS, collateralValue, mulDivDown, ORACLE_PRICE_SCALE, toSharesDown } from "../src/math";
import {
  maxSwapLossBps,
  planClose,
  planDecrease,
  planIncrease,
  worstCaseEquityLossBps,
  type DecreasePlan,
  type IncreasePlan,
  type ProtectionOptions,
} from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot, UserPosition } from "../src/reads";
import {
  assertSkatePool,
  isZeroForOne,
  oracleAmountOut,
  oracleFloorX36,
  oracleMinOut,
  PriceDeviationError,
  StalePriceError,
  type Quoter,
} from "../src/swap";

const USDG = "0x5000000000000000000000000000000000000005" as Address;
const LOW = "0x0100000000000000000000000000000000000001" as Address; // sorts before USDG: collateral is currency0
const HIGH = "0x9000000000000000000000000000000000000009" as Address; // sorts after USDG: collateral is currency1
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const NOW = 1_790_000_000n;

const ASSETS = [
  { symbol: "SYRUP", decimals: 6, usd: 1.0144 },
  { symbol: "BTC", decimals: 8, usd: 120_000 },
  { symbol: "NVDA", decimals: 18, usd: 180 },
  { symbol: "PENNY", decimals: 18, usd: 0.05 },
] as const;

function makeMarket(symbol: string, decimals: number, collateral: Address, hooks: Address = ZERO): SkateMarket {
  return {
    symbol,
    id: `0x${"11".repeat(32)}`,
    params: { loanToken: USDG, collateralToken: collateral, oracle: ZERO, irm: ZERO, lltv: 860000000000000000n },
    collateral: { address: collateral, symbol, decimals, feed: ZERO },
    loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
    pool: poolKeyFor(collateral, USDG, 500, 10, hooks),
    vault: false,
  };
}

function snapshot(market: SkateMarket, usd: number, over: Partial<MarketSnapshot> = {}): MarketSnapshot {
  const oraclePrice = usdToOraclePrice(market, usd);
  return {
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
    borrowRatePerSecond: 0n,
    borrowApy: 0,
    supplyApy: 0,
    utilization: 0.5,
    liquidity: 50_000_000n * 10n ** 6n,
    oraclePrice,
    priceUsd: usd,
    priceUpdatedAt: Number(NOW),
    priceStale: false,
    openCheck: null,
    guard: null,
    swapFeeBps: 5,
    poolPrice: oraclePrice,
    poolDeviationBps: 0,
    tradeFeeBps: 0,
    trims: null,
    ...over,
  };
}

/**
 * A flat pool trading the collateral at the oracle price × (1 + offsetBps) and charging `feeBps`. Positive offsets
 * make buying worse, negative ones make selling worse: what a front-runner or a quote poisoner does to the pool.
 */
function pricedQuoter(market: SkateMarket, oraclePrice: bigint, offsetBps: number, feeBps = 5): Quoter {
  const pool = (oraclePrice * BigInt(10_000 + offsetBps)) / BPS;
  const keep = BPS - BigInt(feeBps);
  const buying = (tokenIn: Address) => tokenIn.toLowerCase() === market.loan.address.toLowerCase();
  return {
    quote: async (_p, tokenIn, amountIn) => {
      const fair = buying(tokenIn) ? (amountIn * ORACLE_PRICE_SCALE) / pool : (amountIn * pool) / ORACLE_PRICE_SCALE;
      return (fair * keep) / BPS;
    },
    quoteIn: async (_p, tokenIn, amountOut) => {
      const fairIn = buying(tokenIn)
        ? (amountOut * pool + ORACLE_PRICE_SCALE - 1n) / ORACLE_PRICE_SCALE
        : (amountOut * ORACLE_PRICE_SCALE + pool - 1n) / pool;
      return (fairIn * BPS + keep - 1n) / keep;
    },
  };
}

/** A position at `leverage` with `equityUsd` of equity at the oracle price. */
function positionAt(snap: MarketSnapshot, leverage: number, equityUsd: number): UserPosition {
  const equity = BigInt(Math.round(equityUsd * 1e6));
  const value = (equity * BigInt(Math.round(leverage * 10_000))) / BPS;
  const collateral = mulDivDown(value, ORACLE_PRICE_SCALE, snap.oraclePrice);
  const debt = value - equity;
  return { collateral, debt, borrowShares: toSharesDown(debt, snap.state.totalBorrowAssets, snap.state.totalBorrowShares) };
}

/**
 * What the router would accept at worst, and what that costs vs the oracle. Mirrors V4Router: output ≥
 * amountOutMinimum and output × 1e36 / input ≥ minHopPriceX36.
 */
function worstFill(snap: MarketSnapshot, direction: "buyCollateral" | "sellCollateral", amountIn: bigint, minOut: bigint, minPriceX36: bigint) {
  const perUnit = (amountIn * minPriceX36 + ORACLE_PRICE_SCALE - 1n) / ORACLE_PRICE_SCALE;
  const out = minOut > perUnit ? minOut : perUnit;
  expect((out * ORACLE_PRICE_SCALE) / amountIn >= minPriceX36).toBe(true);
  // One unit less fails at least one of the router's checks.
  expect(out - 1n < minOut || ((out - 1n) * ORACLE_PRICE_SCALE) / amountIn < minPriceX36).toBe(true);
  const swapValue = direction === "buyCollateral" ? amountIn : collateralValue(amountIn, snap.oraclePrice);
  const outValue = direction === "buyCollateral" ? collateralValue(out, snap.oraclePrice) : out;
  return { out, swapValue, loss: swapValue - outValue };
}

/** The guarantee: the worst accepted fill loses at most maxLossBps of the swap (plus a rounding unit or two). */
function expectBounded(
  snap: MarketSnapshot,
  direction: "buyCollateral" | "sellCollateral",
  amountIn: bigint,
  minOut: bigint,
  minPriceX36: bigint,
  maxLossBps: number,
  o: ProtectionOptions,
) {
  expect(minOut).toBeGreaterThan(0n);
  expect(minPriceX36).toBe(oracleFloorX36(snap.oraclePrice, direction, maxLossBps));
  // Never looser than the oracle allows, whatever the quote said.
  expect(maxLossBps).toBeLessThanOrEqual(maxSwapLossBps(o));
  expect(minOut).toBeGreaterThanOrEqual(oracleMinOut(amountIn, snap.oraclePrice, direction, maxLossBps));
  const { loss, swapValue } = worstFill(snap, direction, amountIn, minOut, minPriceX36);
  // Rounding: the oracle value of one output unit, plus one input unit.
  const unit = direction === "buyCollateral" ? collateralValue(1n, snap.oraclePrice) + 1n : 2n;
  expect(loss).toBeLessThanOrEqual((swapValue * BigInt(maxLossBps)) / BPS + unit);
  return { loss, swapValue };
}

const sells = (plan: DecreasePlan, position: UserPosition) =>
  plan.args.collateralToSell === 2n ** 256n - 1n ? position.collateral : plan.args.collateralToSell;
const buys = (plan: IncreasePlan) => plan.args.borrowAssets + plan.args.equityLoan;

describe("oracle-anchored bounds, every decimals and token order", () => {
  for (const a of ASSETS) {
    for (const [order, address] of [
      ["collateral is currency0", LOW],
      ["collateral is currency1", HIGH],
    ] as const) {
      const market = makeMarket(a.symbol, a.decimals, address);
      const snap = snapshot(market, a.usd);
      const equityUsd = 10_000;
      const collateralEquity = mulDivDown(BigInt(equityUsd) * 10n ** 6n, ORACLE_PRICE_SCALE, snap.oraclePrice);

      describe(`${a.symbol} (${a.decimals} decimals, ${order})`, () => {
        it("routes each direction through the right side of the pool", () => {
          expect(isZeroForOne(market.pool, address)).toBe(address === LOW);
          expect(isZeroForOne(market.pool, USDG)).toBe(address !== LOW);
          assertSkatePool(market);
        });

        // Pool offsets from the oracle: buys get worse as it rises, sells as it falls. ±140 stays inside the
        // 150 bps planning limit with the 5 bps fee; ±160 is past it.
        for (const offset of [-160, -140, -40, 0, 40, 140, 160]) {
          for (const slippageBps of [10, 30, 100]) {
            const o: ProtectionOptions = { slippageBps };

            it(`buys within the oracle limit (pool ${offset} bps, slippage ${slippageBps})`, async () => {
              const quoter = pricedQuoter(market, snap.oraclePrice, offset);
              for (const [label, extra] of [
                ["collateral", { addCollateral: collateralEquity }],
                ["USDG", { addLoan: BigInt(equityUsd) * 10n ** 6n }],
              ] as const) {
                const run = planIncrease({ snap, position: { collateral: 0n, debt: 0n, borrowShares: 0n }, targetLeverage: 3, quoter, ...extra, ...o });
                if (offset + 5 > 150) {
                  await expect(run, label).rejects.toBeInstanceOf(PriceDeviationError);
                  continue;
                }
                const plan = await run;
                expectBounded(snap, "buyCollateral", buys(plan), plan.args.minCollateralOut, plan.args.minPriceX36, plan.preview.maxLossBps, o);
                expect(plan.preview.worstCaseSwapCost).toBeLessThanOrEqual((buys(plan) * BigInt(plan.preview.maxLossBps)) / BPS + 2n);
              }
            });

            it(`sells within the oracle limit (pool ${offset} bps, slippage ${slippageBps})`, async () => {
              const quoter = pricedQuoter(market, snap.oraclePrice, offset);
              const position = positionAt(snap, 3, equityUsd);
              const plans: [string, Promise<DecreasePlan>][] = [
                ["decrease", planDecrease({ snap, position, targetLeverage: 2, quoter, ...o })],
                ["close to USDG", planClose({ snap, position, receive: "loan", quoter, ...o })],
                ["close to collateral", planClose({ snap, position, receive: "collateral", quoter, ...o })],
              ];
              for (const [label, run] of plans) {
                if (-offset + 5 > 150) {
                  await expect(run, label).rejects.toBeInstanceOf(PriceDeviationError);
                  continue;
                }
                const plan = await run;
                const amountIn = sells(plan, position);
                expectBounded(snap, "sellCollateral", amountIn, plan.args.minLoanOut, plan.args.minPriceX36, plan.preview.maxLossBps, o);
                expect(plan.args.minLoanOut, label).toBeGreaterThan(0n);
              }
            });
          }
        }
      });
    }
  }
});

describe("quote poisoning and inconsistent quotes", () => {
  const market = makeMarket("NVDA", 18, HIGH);
  const snap = snapshot(market, 180);
  const position = positionAt(snap, 3, 10_000);
  const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };

  it("a pool pushed just inside the planning limit still can't loosen the bound past maxDeviation + slippage", async () => {
    // Pushed 1.4% against the user before they quote: planning passes, the bound absorbs it, nothing more.
    const open = await planIncrease({ snap, position: empty, addLoan: 10_000n * 10n ** 6n, targetLeverage: 3, quoter: pricedQuoter(market, snap.oraclePrice, 140) });
    expect(open.preview.oracleDeviationBps).toBeGreaterThanOrEqual(140);
    const buy = expectBounded(snap, "buyCollateral", buys(open), open.args.minCollateralOut, open.args.minPriceX36, open.preview.maxLossBps, {});
    expect(Number((buy.loss * BPS) / buy.swapValue)).toBeLessThanOrEqual(180);

    const close = await planClose({ snap, position, receive: "loan", quoter: pricedQuoter(market, snap.oraclePrice, -140) });
    const sell = expectBounded(snap, "sellCollateral", position.collateral, close.args.minLoanOut, close.args.minPriceX36, close.preview.maxLossBps, {});
    expect(Number((sell.loss * BPS) / sell.swapValue)).toBeLessThanOrEqual(180);
  });

  it("refuses when the pool moves against the user between the two quotes", async () => {
    // quoteIn sees a fair pool, then the exact-in quote a pushed one: the oracle limit on the real input catches it.
    const fair = pricedQuoter(market, snap.oraclePrice, 0);
    const pushed = pricedQuoter(market, snap.oraclePrice, 400);
    const quoter: Quoter = { quoteIn: fair.quoteIn, quote: pushed.quote };
    await expect(
      planIncrease({ snap, position: empty, addCollateral: 50n * 10n ** 18n, targetLeverage: 3, quoter }),
    ).rejects.toBeInstanceOf(PriceDeviationError);
  });

  it("holds a USDG top-up that buys no extra leverage to its quote, not just the oracle limit", async () => {
    // Already at 3x; adding USDG at a 2x target buys collateral with the USDG only. The planned target is 0, so the
    // minimum is the quote less slippage (audit SK-04: it used to be the 1.8% oracle limit alone).
    const quoter = pricedQuoter(market, snap.oraclePrice, 0);
    const plan = await planIncrease({ snap, position, addLoan: 1_000n * 10n ** 6n, targetLeverage: 2, quoter });
    expect(plan.args.borrowAssets).toBe(0n);
    const out = await quoter.quote(market.pool, market.loan.address, 1_000n * 10n ** 6n);
    expect(plan.args.minCollateralOut).toBe((out * 9_970n) / 10_000n);
    expect(plan.args.minCollateralOut).toBeGreaterThan(oracleMinOut(1_000n * 10n ** 6n, snap.oraclePrice, "buyCollateral", 180));
    expectBounded(snap, "buyCollateral", buys(plan), plan.args.minCollateralOut, plan.args.minPriceX36, plan.preview.maxLossBps, {});
  });

  it("keeps the quote-based limit when the pool is better than the oracle", async () => {
    // Pool 1% above the oracle: selling fetches more than the oracle value, and the minimum stays near the quote.
    const plan = await planClose({ snap, position, receive: "loan", quoter: pricedQuoter(market, snap.oraclePrice, 100) });
    const fair = collateralValue(position.collateral, snap.oraclePrice);
    expect(plan.args.minLoanOut).toBeGreaterThan(fair);
    expect(plan.preview.worstCaseSwapCost).toBeLessThan(0n);
  });
});

describe("leverage-aware equity cap", () => {
  const market = makeMarket("NVDA", 18, HIGH);
  const snap = snapshot(market, 180);
  const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };
  const equity = 10_000n * 10n ** 6n;

  it("states the a-priori worst case per leverage", () => {
    expect(maxSwapLossBps()).toBe(180);
    expect(worstCaseEquityLossBps(2)).toBe(360); // 2x from collateral: 1.8% of 2x equity
    expect(worstCaseEquityLossBps(4, { slippageBps: 10 })).toBe(640);
    expect(worstCaseEquityLossBps(4, { maxEquityLossBps: 200 })).toBe(200);
  });

  it("tightens the on-chain limit so a 4x open from USDG risks at most 2% of equity", async () => {
    const plan = await planIncrease({ snap, position: empty, addLoan: equity, targetLeverage: 4, quoter: pricedQuoter(market, snap.oraclePrice, 0), maxEquityLossBps: 200 });
    const amountIn = buys(plan);
    expect(plan.preview.maxLossBps).toBe(Number((200n * equity) / amountIn)); // ~50 bps of a 4x swap
    expect(plan.preview.maxLossBps).toBeLessThan(180);
    const { loss } = expectBounded(snap, "buyCollateral", amountIn, plan.args.minCollateralOut, plan.args.minPriceX36, plan.preview.maxLossBps, {});
    expect(loss).toBeLessThanOrEqual((equity * 200n) / BPS + 1n);
  });

  it("caps exits the same way", async () => {
    const position = positionAt(snap, 4, 10_000);
    const plan = await planClose({ snap, position, receive: "loan", quoter: pricedQuoter(market, snap.oraclePrice, 0), maxEquityLossBps: 200 });
    const { loss } = expectBounded(snap, "sellCollateral", position.collateral, plan.args.minLoanOut, plan.args.minPriceX36, plan.preview.maxLossBps, {});
    expect(loss).toBeLessThanOrEqual((equity * 200n) / BPS + 2n);

    const toCollateral = await planClose({ snap, position, receive: "collateral", quoter: pricedQuoter(market, snap.oraclePrice, 0), maxEquityLossBps: 50 });
    expectBounded(snap, "sellCollateral", toCollateral.args.collateralToSell, toCollateral.args.minLoanOut, toCollateral.args.minPriceX36, toCollateral.preview.maxLossBps, {});
    expect(toCollateral.args.minLoanOut).toBeGreaterThan(position.debt);
  });

  it("refuses when the pool is already too far off to fit the cap", async () => {
    // 60 bps off + 5 bps fee is fine on its own, but at 4x the cap leaves ~50 bps of the swap.
    await expect(
      planIncrease({ snap, position: empty, addLoan: equity, targetLeverage: 4, quoter: pricedQuoter(market, snap.oraclePrice, 60), maxEquityLossBps: 200 }),
    ).rejects.toBeInstanceOf(PriceDeviationError);
  });
});

describe("stale price policy", () => {
  const market = makeMarket("NVDA", 18, HIGH);
  const stale = snapshot(market, 180, { priceUpdatedAt: Number(NOW) - 3 * 3600, priceStale: true });
  const quoter = pricedQuoter(market, stale.oraclePrice, 0);
  const position = positionAt(stale, 3, 10_000);
  const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };
  const open = (o: ProtectionOptions = {}) =>
    planIncrease({ snap: stale, position: empty, addLoan: 1_000n * 10n ** 6n, targetLeverage: 2, quoter, ...o });

  it("refuses increases by default, with a short message", async () => {
    const err = await open().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StalePriceError);
    expect((err as StalePriceError).ageSeconds).toBe(3 * 3600);
    expect((err as Error).message).toBe("NVDA price hasn't updated for 3 h. Adding leverage resumes when it does.");
  });

  it("allows decreases and closes by default", async () => {
    await expect(planDecrease({ snap: stale, position, targetLeverage: 2, quoter })).resolves.toBeDefined();
    await expect(planClose({ snap: stale, position, receive: "loan", quoter })).resolves.toBeDefined();
    await expect(planClose({ snap: stale, position, receive: "collateral", quoter })).resolves.toBeDefined();
  });

  it("can allow increases or refuse everything", async () => {
    await expect(open({ refuseWhenStale: false })).resolves.toBeDefined();
    await expect(planClose({ snap: stale, position, receive: "loan", quoter, refuseWhenStale: true })).rejects.toBeInstanceOf(StalePriceError);
  });

  it("takes a custom staleness window", async () => {
    // A 24h-heartbeat feed: 3 h old is fine.
    await expect(open({ maxStalenessSeconds: 24 * 3600 })).resolves.toBeDefined();
    // A fresh-looking snapshot is still stale under a 1 min window when the feed is 2 min old.
    const recent = snapshot(market, 180, { priceUpdatedAt: Number(NOW) - 120 });
    await expect(
      planIncrease({ snap: recent, position: empty, addLoan: 1n * 10n ** 6n, targetLeverage: 2, quoter, maxStalenessSeconds: 60 }),
    ).rejects.toBeInstanceOf(StalePriceError);
  });

  it("never lets a custom window open a paused or unlisted market (A:H655)", async () => {
    const fresh = { priceUpdatedAt: Number(NOW) - 60 };
    const paused = snapshot(market, 180, { ...fresh, openCheck: "paused" });
    const unlisted = snapshot(market, 180, { ...fresh, openCheck: "unlisted" });
    const add = (snap: MarketSnapshot) =>
      planIncrease({ snap, position: empty, addLoan: 1n * 10n ** 6n, targetLeverage: 2, quoter, maxStalenessSeconds: 24 * 3600 });
    await expect(add(paused)).rejects.toBeInstanceOf(StalePriceError);
    await expect(add(unlisted)).rejects.toThrow("NVDA isn't open for new positions.");
    // Exits are unaffected.
    await expect(planClose({ snap: paused, position, receive: "loan", quoter, maxStalenessSeconds: 24 * 3600 })).resolves.toBeDefined();
  });
});

describe("guards", () => {
  const market = makeMarket("NVDA", 18, HIGH);
  const snap = snapshot(market, 180);
  const deployment = {
    generalAdapter1: "0x3000000000000000000000000000000000000003",
    morpho: ZERO,
    uniswap: { universalRouter: "0x4000000000000000000000000000000000000004" },
  } as unknown as SkateDeployment;
  const quoter = pricedQuoter(market, snap.oraclePrice, 0);
  const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };

  it("never lets the floor be 0 or the oracle missing", () => {
    expect(() => oracleFloorX36(0n, "sellCollateral", 0)).toThrow();
    expect(() => oracleAmountOut(1n, 0n, "buyCollateral")).toThrow();
    expect(oracleFloorX36(10_000n, "sellCollateral", 9_999)).toBe(1n);
    expect(() => oracleFloorX36(1n, "sellCollateral", 50)).toThrow("Oracle price out of range");
  });

  it("rejects bad protection settings", async () => {
    for (const bad of [{ slippageBps: -1 }, { slippageBps: 0.5 }, { maxOracleDeviationBps: 10_000 }, { deadlineSeconds: 0 }]) {
      await expect(planIncrease({ snap, position: empty, addLoan: 10n ** 6n, targetLeverage: 2, quoter, ...bad })).rejects.toThrow("Invalid");
    }
  });

  it("refuses hooked or mismatched pools and missing floors", async () => {
    const plan = await planIncrease({ snap, position: empty, addLoan: 1_000n * 10n ** 6n, targetLeverage: 2, quoter });
    const user = "0x6000000000000000000000000000000000000006" as Address;
    expect(buildOpenBundle({ deployment, market, user }, plan.args).length).toBeGreaterThan(0);

    const hooked = makeMarket("NVDA", 18, HIGH, "0x00000000000000000000000000000000000000c4");
    expect(() => buildOpenBundle({ deployment, market: hooked, user }, plan.args)).toThrow("NVDA pool has a hook");
    const wrongToken = { ...market, pool: poolKeyFor(LOW, USDG, 500, 10, ZERO) };
    expect(() => buildOpenBundle({ deployment, market: wrongToken, user }, plan.args)).toThrow("doesn't match");
    const unsorted = { ...market, pool: { ...market.pool, currency0: market.pool.currency1, currency1: market.pool.currency0 } };
    expect(() => buildOpenBundle({ deployment, market: unsorted, user }, plan.args)).toThrow("doesn't match");
    expect(() => buildOpenBundle({ deployment, market, user }, { ...plan.args, minPriceX36: 0n })).toThrow("no price floor");
    expect(() => buildOpenBundle({ deployment, market, user }, { ...plan.args, minCollateralOut: 0n })).toThrow("no price floor");

    const position = positionAt(snap, 3, 10_000);
    const close = await planClose({ snap, position, receive: "loan", quoter });
    expect(() => buildDeleverageBundle({ deployment, market: hooked, user }, close.args)).toThrow("hook");
    expect(() => buildDeleverageBundle({ deployment, market, user }, { ...close.args, minLoanOut: 0n })).toThrow("no price floor");
  });

  it("puts the plan's bounds, the adapter and the deadline into the router call", async () => {
    const plan = await planIncrease({ snap, position: empty, addLoan: 1_000n * 10n ** 6n, targetLeverage: 2, quoter });
    const user = "0x6000000000000000000000000000000000000006" as Address;
    const bundle = buildOpenBundle({ deployment, market, user }, plan.args);
    const supply = bundle.find((c) => c.callbackHash !== `0x${"00".repeat(32)}`)!;
    // Pull the inner Call[] back out of morphoSupplyCollateral's `data` argument.
    const [, , , data] = decodeAbiParameters(
      [
        { type: "tuple", components: [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }] },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes" },
      ],
      `0x${supply.data.slice(10)}` as Hex,
    );
    const [inner] = decodeAbiParameters(
      [{ type: "tuple[]", components: [{ type: "address" }, { type: "bytes" }, { type: "uint256" }, { type: "bool" }, { type: "bytes32" }] }],
      data,
    );
    const routerCall = inner.find((c) => c[0].toLowerCase() === deployment.uniswap.universalRouter.toLowerCase())!;
    const { args } = decodeFunctionData({ abi: universalRouterAbi, data: routerCall[1] });
    const [, inputs, deadline] = args as readonly [Hex, readonly Hex[], bigint];
    expect(deadline).toBe(plan.args.deadline);
    expect(deadline).toBe(NOW + 600n);
    const [, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], inputs[0]!);
    const [swap] = decodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            { name: "poolKey", type: "tuple", components: [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }] },
            { name: "zeroForOne", type: "bool" },
            { name: "amountIn", type: "uint128" },
            { name: "amountOutMinimum", type: "uint128" },
            { name: "minHopPriceX36", type: "uint256" },
            { name: "hookData", type: "bytes" },
          ],
        },
      ],
      params[1]!,
    );
    expect(swap.amountOutMinimum).toBe(plan.args.minCollateralOut);
    expect(swap.minHopPriceX36).toBe(plan.args.minPriceX36);
    expect(swap.poolKey[4]).toBe(ZERO);
    const [, recipient] = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], params[2]!);
    expect(recipient.toLowerCase()).toBe(deployment.generalAdapter1.toLowerCase());
  });
});

describe("yield market (syrupUSDG-like) soft depeg", () => {
  // 6 decimals, priced at Maple's exchange rate (~1.0145 USDG), 0.08% pool, 91.5% LLTV: loops run at ~8x.
  const market: SkateMarket = {
    ...makeMarket("syrupUSDG", 6, HIGH),
    pool: poolKeyFor(HIGH, USDG, 800, 5, ZERO),
    vault: false,
  };
  const snap = snapshot(market, 1.0145, { swapFeeBps: 8 });
  const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };
  const position = positionAt(snap, 8, 10_000);
  const equity = 10_000n * 10n ** 6n;
  const pool = (offsetBps: number) => pricedQuoter(market, snap.oraclePrice, offsetBps, 8);

  it("refuses exits when the pool trades more than the limit below the rate", async () => {
    for (const run of [
      planClose({ snap, position, receive: "loan", quoter: pool(-200) }),
      planClose({ snap, position, receive: "collateral", quoter: pool(-200) }),
      planDecrease({ snap, position, targetLeverage: 4, quoter: pool(-200) }),
    ]) {
      const err = await run.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PriceDeviationError);
      expect((err as PriceDeviationError).name).toBe("PriceDeviationError");
      expect((err as PriceDeviationError).maxBps).toBe(150);
      expect((err as PriceDeviationError).deviationBps).toBeGreaterThan(200);
    }
    const err = (await planClose({ snap, position, receive: "loan", quoter: pool(-200) }).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe("Pool price is 2.07% worse than the oracle (limit 1.50%). Try a smaller amount or wait.");
  });

  it("lets a 1% depeg through at the default limit, at ~9% of equity for an 8x exit, unless equity is capped", async () => {
    const plan = await planClose({ snap, position, receive: "loan", quoter: pool(-100) });
    // Expected cost vs the rate: ~1.08% of an 8x swap.
    expect(Number((plan.preview.swapCost * 10_000n) / equity)).toBeGreaterThan(800);
    expect(Number((plan.preview.worstCaseSwapCost * 10_000n) / equity)).toBeGreaterThan(1_000);

    const err = await planClose({ snap, position, receive: "loan", quoter: pool(-100), maxEquityLossBps: 200 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PriceDeviationError);
    expect([24, 25]).toContain((err as PriceDeviationError).maxBps); // 2% of equity over an 8x swap
  });

  it("refuses opens when the pool trades above the rate, tightly under an equity cap", async () => {
    await expect(planIncrease({ snap, position: empty, addCollateral: equity, targetLeverage: 8, quoter: pool(200) })).rejects.toBeInstanceOf(
      PriceDeviationError,
    );
    // 0.5% over the rate passes the 1.5% default but costs ~3.5% of equity at 8x; a 2% equity cap refuses it.
    const loose = await planIncrease({ snap, position: empty, addCollateral: equity, targetLeverage: 8, quoter: pool(50) });
    expect(Number((loose.preview.swapCost * 10_000n) / equity)).toBeGreaterThan(350);
    const err = await planIncrease({ snap, position: empty, addCollateral: equity, targetLeverage: 8, quoter: pool(50), maxEquityLossBps: 200 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PriceDeviationError);
    // At par the same cap plans fine.
    await expect(
      planIncrease({ snap, position: empty, addCollateral: equity, targetLeverage: 8, quoter: pool(0), maxEquityLossBps: 200 }),
    ).resolves.toBeDefined();
  });

  it("plans a user-confirmed wider exit and states its worst case", async () => {
    const o = { maxOracleDeviationBps: 300, slippageBps: 10 };
    const plan = await planClose({ snap, position, receive: "loan", quoter: pool(-200), ...o });
    expect(plan.preview.maxLossBps).toBe(310);
    expectBounded(snap, "sellCollateral", position.collateral, plan.args.minLoanOut, plan.args.minPriceX36, plan.preview.maxLossBps, o);
    // The quote-based minimum still binds: a sandwich after signing gets at most the 0.1% slippage.
    expect(plan.args.minLoanOut).toBe(((await pool(-200).quote(market.pool, market.collateral.address, position.collateral)) * 9_990n) / 10_000n);
  });
});
