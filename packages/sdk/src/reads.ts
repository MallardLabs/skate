import type { Address, PublicClient } from "viem";
import { feedAbi, irmAbi, morphoAbi, oracleAbi, swapperAbi, tokenAbi } from "./abis";
import type { SkateDeployment, SkateMarket } from "./deployments";
import { accrue, rateToApy, supplyApy, toAssetsUp, utilization, type MarketState } from "./math";
import { oraclePriceToUsd } from "./position";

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
  /** True when the collateral price is older than the swapper's stale window (e.g. stock market closed). */
  priceStale: boolean;
  swapFeeBps: number;
  staleSwapFeeBps: number;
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
  const [block, raw, oraclePrice, feed, stale, feeBps, staleFeeBps] = await Promise.all([
    client.getBlock(),
    client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "market", args: [market.id] }),
    client.readContract({ address: market.params.oracle, abi: oracleAbi, functionName: "price" }),
    client.readContract({ address: market.collateral.feed, abi: feedAbi, functionName: "latestRoundData" }),
    client.readContract({ address: d.swapper, abi: swapperAbi, functionName: "isStale", args: [market.collateral.address] }),
    client.readContract({ address: d.swapper, abi: swapperAbi, functionName: "feeBps" }),
    client.readContract({ address: d.swapper, abi: swapperAbi, functionName: "staleFeeBps" }),
  ]);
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
    priceStale: stale,
    swapFeeBps: Number(feeBps),
    staleSwapFeeBps: Number(staleFeeBps),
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
  collateralAllowance: bigint;
  loanAllowance: bigint;
  /** Whether GeneralAdapter1 may act on the user's Morpho positions. */
  adapterAuthorized: boolean;
  morphoNonce: bigint;
}

export async function readWallet(
  client: PublicClient,
  d: SkateDeployment,
  market: SkateMarket,
  user: Address,
): Promise<WalletState> {
  const t = (address: Address, functionName: "balanceOf" | "allowance", args: readonly Address[]) =>
    client.readContract({ address, abi: tokenAbi, functionName, args } as never) as Promise<bigint>;
  const [collateralBalance, loanBalance, collateralAllowance, loanAllowance, adapterAuthorized, morphoNonce] =
    await Promise.all([
      t(market.collateral.address, "balanceOf", [user]),
      t(market.loan.address, "balanceOf", [user]),
      t(market.collateral.address, "allowance", [user, d.generalAdapter1]),
      t(market.loan.address, "allowance", [user, d.generalAdapter1]),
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
