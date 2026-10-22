/**
 * A dummy world for the web's tests: the bundled testnet NVDA market (addresses only), a deep x*y=k pool and
 * snapshots built in memory. No RPC.
 */
import { deployments, getMarket, usdToOraclePrice, type MarketSnapshot, type Quoter, type SkateDeployment, type UserPosition } from "@skate/sdk";

export const d: SkateDeployment = deployments[46630]!;
export const nvda = getMarket(d, "NVDA");
export const PRICE = 180;
export const NOW = 1_790_000_000n;
export const oraclePrice = usdToOraclePrice(nvda, PRICE);

export function snapAt(tradeFeeBps: number, over: Partial<MarketSnapshot> = {}): MarketSnapshot {
  return {
    market: nvda,
    timestamp: NOW,
    state: {
      totalSupplyAssets: 10n ** 14n,
      totalSupplyShares: 10n ** 20n,
      totalBorrowAssets: 5n * 10n ** 13n,
      totalBorrowShares: 5n * 10n ** 19n,
      lastUpdate: NOW,
      fee: 0n,
    },
    borrowRatePerSecond: 0n,
    borrowApy: 0,
    supplyApy: 0,
    utilization: 0.5,
    liquidity: 5n * 10n ** 13n,
    oraclePrice,
    priceUsd: PRICE,
    priceUpdatedAt: Number(NOW),
    priceStale: false,
    openCheck: "ok",
    guard: { maxAge: [3600, 0, 0, 0], maxPremiumBps: 300, minChunk: 0n, poolId: `0x${"0".repeat(64)}` },
    swapFeeBps: 5,
    swapFeePips: 500,
    poolPrice: oraclePrice,
    poolDeviationBps: 0,
    tradeFeeBps,
    accountVersion: d.accounts!.version,
    trims: null,
    trimsUnknown: false,
    ...over,
  };
}

const USDG = nvda.loan.address.toLowerCase();
const DEPTH = 50_000_000;
const RESERVE = DEPTH / PRICE;
const LP = 0.0005;

/** A pool $50M deep at the oracle price, with a 5 bps fee. */
export const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) => {
    if (tokenIn.toLowerCase() === USDG) {
      const u = (Number(amountIn) / 1e6) * (1 - LP);
      return BigInt(Math.floor(((RESERVE * u) / (DEPTH + u)) * 1e18));
    }
    const n = (Number(amountIn) / 1e18) * (1 - LP);
    return BigInt(Math.floor(((DEPTH * n) / (RESERVE + n)) * 1e6));
  },
  quoteIn: async (_p, tokenIn, amountOut) => {
    if (tokenIn.toLowerCase() === USDG) {
      const o = Number(amountOut) / 1e18;
      return BigInt(Math.ceil(((DEPTH * o) / (RESERVE - o) / (1 - LP)) * 1e6));
    }
    const o = Number(amountOut) / 1e6;
    return BigInt(Math.ceil(((RESERVE * o) / (DEPTH - o) / (1 - LP)) * 1e18));
  },
} as Quoter;

export const EMPTY: UserPosition = { collateral: 0n, debt: 0n, borrowShares: 0n };
/** A 2x position: 100 NVDA ($18,000) against $9,000 of debt. */
export const HELD: UserPosition = { collateral: 100n * 10n ** 18n, debt: 9_000n * 10n ** 6n, borrowShares: 9_000n * 10n ** 12n };
