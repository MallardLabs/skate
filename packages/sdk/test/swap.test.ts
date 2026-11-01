import { decodeAbiParameters, decodeFunctionData, maxUint256, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { universalRouterAbi } from "../src/abis";
import { poolKeyFor, type SkateMarket } from "../src/deployments";
import { ORACLE_PRICE_SCALE } from "../src/math";
import { planClose, planIncrease } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import {
  encodeRouterSwap,
  isZeroForOne,
  oracleFloorX36,
  priceDeviationBps,
  PriceDeviationError,
  shortfallBps,
  sqrtPriceToOraclePrice,
  type Quoter,
} from "../src/swap";

const USDG = "0x1000000000000000000000000000000000000001" as Address;
const NVDA = "0x2000000000000000000000000000000000000002" as Address;
const ADAPTER = "0x3000000000000000000000000000000000000003" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770000000000000000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const PRICE = usdToOraclePrice(market, 180); // 180 USDG per NVDA

function snapshot(): MarketSnapshot {
  return {
    market,
    timestamp: 1_790_000_000n,
    state: {
      totalSupplyAssets: 10_000_000n * 10n ** 6n,
      totalSupplyShares: 10_000_000n * 10n ** 12n,
      totalBorrowAssets: 0n,
      totalBorrowShares: 0n,
      lastUpdate: 1_790_000_000n,
      fee: 0n,
    },
    borrowRatePerSecond: 0n,
    borrowApy: 0,
    supplyApy: 0,
    utilization: 0,
    liquidity: 10_000_000n * 10n ** 6n,
    oraclePrice: PRICE,
    priceUsd: 180,
    priceUpdatedAt: 1_790_000_000,
    priceStale: false,
    openCheck: null,
    guard: null,
    swapFeeBps: 5,
    poolPrice: PRICE,
    poolDeviationBps: 0,
    tradeFeeBps: 0,
    trims: null,
  };
}

/** A pool that fills `discountBps` worse than the oracle (fee + impact + any manipulation). */
function fakeQuoter(discountBps: bigint): Quoter {
  const fairOut = (tokenIn: Address, amountIn: bigint) =>
    tokenIn === USDG ? (amountIn * ORACLE_PRICE_SCALE) / PRICE : (amountIn * PRICE) / ORACLE_PRICE_SCALE;
  return {
    quote: async (_pool, tokenIn, amountIn) => (fairOut(tokenIn, amountIn) * (10_000n - discountBps)) / 10_000n,
    quoteIn: async (_pool, tokenIn, amountOut) => {
      const fairIn = tokenIn === USDG ? (amountOut * PRICE) / ORACLE_PRICE_SCALE : (amountOut * ORACLE_PRICE_SCALE) / PRICE;
      return (fairIn * 10_000n) / (10_000n - discountBps) + 1n;
    },
  };
}

const empty = { collateral: 0n, borrowShares: 0n, debt: 0n };

describe("UniversalRouter encoding", () => {
  it("sorts the pool key and picks the swap direction", () => {
    expect(market.pool.currency0).toBe(USDG);
    expect(isZeroForOne(market.pool, USDG)).toBe(true);
    expect(isZeroForOne(market.pool, NVDA)).toBe(false);
    expect(() => isZeroForOne(market.pool, ADAPTER)).toThrow();
  });

  it("encodes a sale as V4_SWAP [SETTLE balance, SWAP_EXACT_IN_SINGLE open delta, TAKE all] with every guard", () => {
    const data = encodeRouterSwap(market.pool, NVDA, ADAPTER, { minAmountOut: 123n, minPriceX36: 456n, deadline: 789n }, maxUint256);
    const { functionName, args } = decodeFunctionData({ abi: universalRouterAbi, data });
    expect(functionName).toBe("execute");
    const [commands, inputs, deadline] = args as readonly [string, readonly `0x${string}`[], bigint];
    expect(commands).toBe("0x10");
    expect(deadline).toBe(789n);

    const [actions, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], inputs[0]!);
    expect(actions).toBe("0x0b060e");
    const [settleCurrency, settleAmount, payerIsUser] = decodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "bool" }],
      params[0]!,
    );
    expect(settleCurrency.toLowerCase()).toBe(NVDA.toLowerCase());
    expect(settleAmount).toBe(1n << 255n); // ActionConstants.CONTRACT_BALANCE: a sale sells what the router holds (buys: routerSettle.test.ts)
    expect(payerIsUser).toBe(false);

    const [swap] = decodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            {
              name: "poolKey",
              type: "tuple",
              components: [
                { name: "currency0", type: "address" },
                { name: "currency1", type: "address" },
                { name: "fee", type: "uint24" },
                { name: "tickSpacing", type: "int24" },
                { name: "hooks", type: "address" },
              ],
            },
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
    expect(swap.zeroForOne).toBe(false);
    expect(swap.amountIn).toBe(0n); // OPEN_DELTA: everything settled above
    expect(swap.amountOutMinimum).toBe(123n);
    expect(swap.minHopPriceX36).toBe(456n);
    expect(swap.poolKey.fee).toBe(500);

    const [takeCurrency, recipient, takeAmount] = decodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint256" }],
      params[2]!,
    );
    expect(takeCurrency.toLowerCase()).toBe(USDG.toLowerCase());
    expect(recipient.toLowerCase()).toBe(ADAPTER.toLowerCase());
    expect(takeAmount).toBe(0n);
  });
});

describe("oracle bounds", () => {
  it("measures shortfall only on the bad side", () => {
    expect(shortfallBps(10_000n, 9_850n, "received")).toBe(150);
    expect(shortfallBps(10_000n, 10_100n, "received")).toBe(0);
    expect(shortfallBps(10_000n, 10_150n, "paid")).toBe(150);
    expect(shortfallBps(10_000n, 9_900n, "paid")).toBe(0);
  });

  it("sets the on-chain floor at the oracle rate less the tolerance, in both directions", () => {
    // Selling NVDA: USDG raw per NVDA raw ×1e36 is the Morpho price itself.
    expect(oracleFloorX36(PRICE, "sellCollateral", 0)).toBe(PRICE);
    expect(oracleFloorX36(PRICE, "sellCollateral", 180)).toBe((PRICE * 9_820n) / 10_000n);
    // Buying NVDA: the inverse.
    expect(oracleFloorX36(PRICE, "buyCollateral", 0)).toBe((ORACLE_PRICE_SCALE * ORACLE_PRICE_SCALE) / PRICE);
  });

  it("converts a pool sqrtPrice back to the oracle's units for either token order", () => {
    // USDG is currency0, so the pool price is NVDA per USDG: 1/PRICE.
    const ratioX192 = ((1n << 192n) * ORACLE_PRICE_SCALE) / PRICE;
    let sqrt = ratioX192;
    for (let next = (sqrt + 1n) / 2n; next < sqrt; next = (sqrt + ratioX192 / sqrt) / 2n) sqrt = next;
    const back = sqrtPriceToOraclePrice(market, sqrt);
    expect(priceDeviationBps(back, PRICE)).toBe(0);
  });
});

describe("planning guards", () => {
  it("plans normally when the pool fills near the oracle", async () => {
    const plan = await planIncrease({
      snap: snapshot(),
      position: empty,
      addCollateral: 10n * 10n ** 18n,
      targetLeverage: 3,
      quoter: fakeQuoter(10n),
    });
    expect(plan.preview.oracleDeviationBps).toBeLessThanOrEqual(11);
    expect(plan.args.deadline).toBe(1_790_000_000n + 600n);
    // The floor allows deviation + slippage (150 + 30 bps) below the oracle rate.
    expect(plan.args.minPriceX36).toBe(oracleFloorX36(PRICE, "buyCollateral", 180));
    // Worst case: the fill lands exactly on the minimum.
    expect(plan.preview.worstCaseSwapCost).toBeGreaterThan(plan.preview.swapCost);
  });

  it("refuses an open when the pool is 2% off the oracle", async () => {
    await expect(
      planIncrease({ snap: snapshot(), position: empty, addCollateral: 10n * 10n ** 18n, targetLeverage: 3, quoter: fakeQuoter(200n) }),
    ).rejects.toBeInstanceOf(PriceDeviationError);
  });

  it("respects a custom deviation limit", async () => {
    const plan = await planIncrease({
      snap: snapshot(),
      position: empty,
      addCollateral: 10n * 10n ** 18n,
      targetLeverage: 3,
      quoter: fakeQuoter(200n),
      maxOracleDeviationBps: 300,
    });
    expect(plan.preview.oracleDeviationBps).toBeGreaterThanOrEqual(200);
  });

  it("refuses a close when the sale would fetch too little", async () => {
    const position = { collateral: 30n * 10n ** 18n, borrowShares: 3_600n * 10n ** 12n, debt: 3_600n * 10n ** 6n };
    await expect(planClose({ snap: snapshot(), position, receive: "loan", quoter: fakeQuoter(200n) })).rejects.toBeInstanceOf(
      PriceDeviationError,
    );
    await expect(planClose({ snap: snapshot(), position, receive: "collateral", quoter: fakeQuoter(200n) })).rejects.toBeInstanceOf(
      PriceDeviationError,
    );
    const ok = await planClose({ snap: snapshot(), position, receive: "loan", quoter: fakeQuoter(10n) });
    expect(ok.args.minLoanOut).toBeGreaterThan(position.debt);
  });
});
