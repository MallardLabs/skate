import type { Address, PublicClient } from "viem";
import { accountFactoryAbi, feedAbi, irmAbi, morphoAbi, oracleAbi, preLiquidationAbi, tokenAbi } from "./abis";
import type { SkateDeployment, SkateMarket } from "./deployments";
import { accrue, rateToApy, supplyApy, toAssetsUp, utilization, type MarketState } from "./math";
import { oraclePriceToUsd } from "./position";
import { priceDeviationBps, readPoolSqrtPrice, sqrtPriceToOraclePrice } from "./swap";

/** A collateral price older than this is "frozen": tokenized stocks outside US market hours, or a lagging feed. */
export const FEED_STALE_AFTER_S = 30 * 60;

export interface MarketSnapshot {
  market: SkateMarket;
  /** Block timestamp the snapshot was taken at. */
  timestamp: bigint;
  /** Totals with interest accrued to `timestamp`. */
  state: MarketState;
  borrowRatePerSecond: bigint;
  borrowApy: number;
  supplyApy: number;
  utilization: number;
  /** USDG available to borrow. */
  liquidity: bigint;
  /** Morpho oracle price, scaled 1e36 (decimals-adjusted). */
  oraclePrice: bigint;
  priceUsd: number;
  /** Collateral feed's last publish time (unix seconds). */
  priceUpdatedAt: number;
  /** True when the collateral price is older than FEED_STALE_AFTER_S (e.g. stock market closed). */
  priceStale: boolean;
  /** The Uniswap pool's LP fee, in bps. */
  swapFeeBps: number;
  /** The pool's current price in the oracle's units (0 if the pool doesn't exist). */
  poolPrice: bigint;
  /** |pool / oracle − 1| in bps: how far the pool trades from the oracle before any trade of ours. */
  poolDeviationBps: number;
  /** skate9's share of the interest on positions held in a skate9 account, in bps (0 without accounts). */
  skateFeeBps: number;
  /** Gentle trims on this market (Morpho PreLiquidation), or null when there are none. */
  trims: TrimParams | null;
}

/** A market's gentle trims: they start at `preLltv` and repay preLCF1..preLCF2 of the debt per step for a fee of
 * preLIF1..preLIF2 (all WAD-scaled), rising as the position nears Morpho's liquidation line. */
export interface TrimParams {
  address: Address;
  preLltv: bigint;
  preLCF1: bigint;
  preLCF2: bigint;
  preLIF1: bigint;
  preLIF2: bigint;
}

const ZERO = "0x0000000000000000000000000000000000000000";

async function readTrims(client: PublicClient, d: SkateDeployment, market: SkateMarket): Promise<TrimParams | null> {
  if (!d.accounts) return null;
  const address = await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "preLiquidationOf", args: [market.id] });
  if (address === ZERO) return null;
  const p = await client.readContract({ address, abi: preLiquidationAbi, functionName: "preLiquidationParams" });
  return { address, preLltv: p.preLltv, preLCF1: p.preLCF1, preLCF2: p.preLCF2, preLIF1: p.preLIF1, preLIF2: p.preLIF2 };
}

const marketTuple = (r: readonly bigint[]): MarketState => ({
  totalSupplyAssets: r[0]!,
  totalSupplyShares: r[1]!,
  totalBorrowAssets: r[2]!,
  totalBorrowShares: r[3]!,
  lastUpdate: r[4]!,
  fee: r[5]!,
});

export async function readMarketSnapshot(
  client: PublicClient,
  d: SkateDeployment,
  market: SkateMarket,
): Promise<MarketSnapshot> {
  const [block, raw, oraclePrice, feed, sqrtPriceX96, skateFeeBps, trims] = await Promise.all([
    client.getBlock(),
    client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "market", args: [market.id] }),
    client.readContract({ address: market.params.oracle, abi: oracleAbi, functionName: "price" }),
    client.readContract({ address: market.collateral.feed, abi: feedAbi, functionName: "latestRoundData" }),
    readPoolSqrtPrice(client, d, market.pool),
    d.accounts
      ? client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "feeBps", args: [market.id] })
      : Promise.resolve(0),
    readTrims(client, d, market).catch(() => null),
  ]);
  const poolPrice = sqrtPriceToOraclePrice(market, sqrtPriceX96);
  const stored = marketTuple(raw);
  const borrowRatePerSecond = await client.readContract({
    address: market.params.irm,
    abi: irmAbi,
    functionName: "borrowRateView",
    args: [market.params, stored],
  });
  const state = accrue(stored, borrowRatePerSecond, block.timestamp);

  return {
    market,
    timestamp: block.timestamp,
    state,
    borrowRatePerSecond,
    borrowApy: rateToApy(borrowRatePerSecond),
    supplyApy: supplyApy(borrowRatePerSecond, state),
    utilization: utilization(state),
    liquidity: state.totalSupplyAssets - state.totalBorrowAssets,
    oraclePrice,
    priceUsd: oraclePriceToUsd(market, oraclePrice),
    priceUpdatedAt: Number(feed[3]),
    priceStale: Number(block.timestamp - feed[3]) > FEED_STALE_AFTER_S,
    swapFeeBps: market.pool.fee / 100,
    poolPrice,
    poolDeviationBps: priceDeviationBps(poolPrice, oraclePrice),
    skateFeeBps: Number(skateFeeBps),
    trims,
  };
}

export interface UserPosition {
  collateral: bigint;
  borrowShares: bigint;
  /** Debt with interest accrued to the snapshot time, rounded up. */
  debt: bigint;
}

export async function readPosition(
  client: PublicClient,
  d: SkateDeployment,
  snap: MarketSnapshot,
  user: Address,
): Promise<UserPosition> {
  const [, borrowShares, collateral] = await client.readContract({
    address: d.morpho,
    abi: morphoAbi,
    functionName: "position",
    args: [snap.market.id, user],
  });
  const debt = toAssetsUp(borrowShares, snap.state.totalBorrowAssets, snap.state.totalBorrowShares);
  return { collateral, borrowShares, debt };
}

export interface WalletState {
  collateralBalance: bigint;
  loanBalance: bigint;
  /** Allowances to `spender`: the user's skate9 account, or GeneralAdapter1 for wallet-held positions. */
  collateralAllowance: bigint;
  loanAllowance: bigint;
  /** Whether GeneralAdapter1 may act on the user's Morpho positions (only wallet-held positions need it). */
  adapterAuthorized: boolean;
  morphoNonce: bigint;
}

/** The user's balances, allowances to `spender` (default GeneralAdapter1) and Morpho authorization. */
export async function readWallet(
  client: PublicClient,
  d: SkateDeployment,
  market: SkateMarket,
  user: Address,
  spender: Address = d.generalAdapter1,
): Promise<WalletState> {
  const t = (address: Address, functionName: "balanceOf" | "allowance", args: readonly Address[]) =>
    client.readContract({ address, abi: tokenAbi, functionName, args } as never) as Promise<bigint>;
  const [collateralBalance, loanBalance, collateralAllowance, loanAllowance, adapterAuthorized, morphoNonce] =
    await Promise.all([
      t(market.collateral.address, "balanceOf", [user]),
      t(market.loan.address, "balanceOf", [user]),
      t(market.collateral.address, "allowance", [user, spender]),
      t(market.loan.address, "allowance", [user, spender]),
      client.readContract({
        address: d.morpho,
        abi: morphoAbi,
        functionName: "isAuthorized",
        args: [user, d.generalAdapter1],
      }),
      client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "nonce", args: [user] }),
    ]);
  return { collateralBalance, loanBalance, collateralAllowance, loanAllowance, adapterAuthorized, morphoNonce };
}
