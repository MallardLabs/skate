import { BaseError, ContractFunctionRevertedError, type Address, type Hex, type PublicClient } from "viem";
import {
  accountFactoryAbi,
  accountFactoryAbiFor,
  feedAbi,
  irmAbi,
  mirrorRouterAbi,
  morphoAbi,
  oracleAbi,
  preLiquidationAbi,
  tokenAbi,
  type AccountVersion,
} from "./abis";
import { chainProfile, robinhoodTestnet } from "./chains";
import type { SkateDeployment, SkateMarket } from "./deployments";
import { accrue, rateToApy, supplyApy, toAssetsUp, utilization, type MarketState } from "./math";
import { oraclePriceToUsd } from "./position";
import { priceDeviationBps, readPoolSqrtPrice, sqrtPriceToOraclePrice } from "./swap";

/**
 * A collateral price older than this looks "frozen" on Robinhood Chain (other chains: chainProfile's feedStaleAfterS):
 * past its feed's 24 h heartbeat and 2 h of grace, so a feed that stopped publishing. Only a hint for the app's
 * notices: whether a position may grow is the account factory's on-chain price guard (`openCheck`), which allows each
 * feed its own heartbeat (a day, or 100 hours for a stock over a long weekend). Market hours are not this: a closed
 * stock market's price is just as old as its last round, which the app takes from the session calendar.
 */
export const FEED_STALE_AFTER_S = chainProfile(robinhoodTestnet.id).feedStaleAfterS;

/** Whether a feed round published at `updatedAt` looks frozen at block time `now` on `chainId` (feedStaleAfterS). */
export function feedLooksStale(chainId: number | undefined, now: bigint, updatedAt: bigint): boolean {
  return Number(now - updatedAt) > chainProfile(chainId).feedStaleAfterS;
}

/**
 * Whether a position may grow on a market right now, per the account factory's `checkOpen` (the same check every open
 * and chunk fill runs on-chain): "ok"; "stale" when a feed is past its max age; "paused" when the collateral's issuer
 * paused its price (a corporate action); "unlisted" when skate9 has delisted the market. Null when the deployment has
 * no price guard to ask.
 */
export type OpenCheck = "ok" | "stale" | "paused" | "unlisted";

/** A market's price guard and chunk minimum, as the account factory holds them. */
export interface MarketGuard {
  /** Max age in seconds of each oracle feed (BASE_FEED_1, BASE_FEED_2, QUOTE_FEED_1, QUOTE_FEED_2); 0 for unused. */
  maxAge: readonly [number, number, number, number];
  /** How far above the oracle value a buy may fill, in bps (0: no check). */
  maxPremiumBps: number;
  /** Least loan token per chunk of a chunk order. */
  minChunk: bigint;
  /** The market's Uniswap v4 pool the factory checks buys against (zero when none). */
  poolId: Hex;
  /**
   * v9: the collateral trades in exchange hours (NVDA, MSTR). No keeper fills while the session is closed (Saturday
   * 00:00 to Monday 02:00 UTC), and in session its feeds may be at most a day and a bit old.
   */
  session?: boolean;
  /** v9: the factory asks the collateral whether its issuer paused the price. */
  pauseProbe?: boolean;
}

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
  /** Collateral feed's last publish time (unix seconds); the snapshot's own time for a vault market, always current. */
  priceUpdatedAt: number;
  /** True when the collateral price is past its feed's heartbeat (feedLooksStale): a notice hint, not market hours. */
  priceStale: boolean;
  /** Whether a position may grow right now (the factory's on-chain price guard), or null where there is none. */
  openCheck: OpenCheck | null;
  /** The market's price guard and chunk minimum, or null without one. */
  guard: MarketGuard | null;
  /**
   * The Uniswap pool's LP fee in whole bps, rounded up (0 for a vault market: deposits and redeems are free). Plan with
   * poolFeeBps (plan.ts), which takes `swapFeePips` when the snapshot has it.
   */
  swapFeeBps: number;
  /** The pool's LP fee as its key holds it, in pips (hundredths of a bip: 500 = 0.05%); 0 for a vault market. */
  swapFeePips?: number;
  /** The pool's current price in the oracle's units (0 if the pool doesn't exist; the oracle's for a vault market). */
  poolPrice: bigint;
  /** |pool / oracle − 1| in bps: how far the pool trades from the oracle before any trade of ours. */
  poolDeviationBps: number;
  /**
   * skate9's fee on each trade of a position held in a skate9 account, in bps: of what a buy puts in, of what a sale
   * brings back, and of collateral withdrawn (0 without accounts).
   */
  tradeFeeBps: number;
  /** The account version `tradeFeeBps` is for (the deployment's current one; null without accounts): v9 rounds it up. */
  accountVersion?: AccountVersion | null;
  /**
   * Gentle trims on this market (Morpho PreLiquidation, the deployment's pinned contract), or null when there are none
   * or `trimsUnknown`.
   */
  trims: TrimParams | null;
  /**
   * True when the trims couldn't be read, or the factory named a contract other than the pinned one: `trims` is then
   * null without meaning "none". Planning that depends on the trim line refuses (planChunks).
   */
  trimsUnknown?: boolean;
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

/** Ask the factory whether a position may grow on `market` now; null when this factory has no price guard. */
async function readOpenCheck(client: PublicClient, d: SkateDeployment, market: SkateMarket): Promise<OpenCheck | null> {
  if (!d.accounts) return null;
  try {
    await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "checkOpen", args: [market.params] });
    return "ok";
  } catch (err) {
    const reverted = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    const name = reverted instanceof ContractFunctionRevertedError ? reverted.data?.errorName : undefined;
    if (name === "StalePrice") return "stale";
    if (name === "PricePaused") return "paused";
    if (name === "MarketNotListed") return "unlisted";
    return null;
  }
}

async function readGuard(client: PublicClient, d: SkateDeployment, market: SkateMarket): Promise<MarketGuard | null> {
  if (!d.accounts) return null;
  // guardOf's shape is the factory version's (v9 adds two flags), so read it with that version's ABI.
  const g = (await client.readContract({
    address: d.accounts.factory,
    abi: accountFactoryAbiFor(d.accounts.version) as typeof accountFactoryAbi,
    functionName: "guardOf",
    args: [market.id],
  })) as Omit<MarketGuard, "session" | "pauseProbe"> & { session?: boolean; pauseProbe?: boolean };
  return {
    maxAge: [g.maxAge[0], g.maxAge[1], g.maxAge[2], g.maxAge[3]],
    maxPremiumBps: g.maxPremiumBps,
    minChunk: g.minChunk,
    poolId: g.poolId ?? `0x${"0".repeat(64)}`,
    ...(g.session !== undefined && { session: g.session, pauseProbe: !!g.pauseProbe }),
  };
}

/**
 * The market's trims: null when the factory lists none. What accounts authorize is the factory's trimmerFor answer,
 * and the keeper approves and calls whatever this returns, so only the deployment's pinned contract is trusted: any
 * other answer (a lying RPC, or a contract the deployment file doesn't pin yet) throws, as does a failed read. So does
 * a zero answer on a market that pins one: an RPC could hide the trims that way. There is no fallback to the factory's
 * raw listing, which only trimmerFor vets.
 */
async function readTrims(client: PublicClient, d: SkateDeployment, market: SkateMarket): Promise<TrimParams | null> {
  if (!d.accounts) return null;
  const address = await client.readContract({
    address: d.accounts.factory,
    abi: accountFactoryAbi,
    functionName: "trimmerFor",
    args: [market.params],
  });
  const pinned = market.preLiquidation;
  if (address === ZERO) {
    if (pinned) throw new Error(`${market.symbol}: the factory names no trim contract, but the deployment pins ${pinned}`);
    return null;
  }
  if (!pinned || address.toLowerCase() !== pinned.toLowerCase()) {
    throw new Error(`${market.symbol}: trim contract ${address} isn't the one the deployment pins`);
  }
  const p = await client.readContract({ address: pinned, abi: preLiquidationAbi, functionName: "preLiquidationParams" });
  return { address: pinned, preLltv: p.preLltv, preLCF1: p.preLCF1, preLCF2: p.preLCF2, preLIF1: p.preLIF1, preLIF2: p.preLIF2 };
}

const marketTuple = (r: readonly bigint[]): MarketState => ({
  totalSupplyAssets: r[0]!,
  totalSupplyShares: r[1]!,
  totalBorrowAssets: r[2]!,
  totalBorrowShares: r[3]!,
  lastUpdate: r[4]!,
  fee: r[5]!,
});

/** Uniswap v4's dynamic-fee flag in a PoolKey's fee: the pool sets its fee per swap, which Skate can't size swaps on. */
export const DYNAMIC_FEE_FLAG = 0x800000;

/** A pool key's LP fee (pips) in whole bps, rounded up. Refuses a dynamic-fee pool and a fee that isn't one. */
export function poolFeePipsToBps(pips: number, symbol = "This market"): bigint {
  if (Number.isInteger(pips) && pips & DYNAMIC_FEE_FLAG) throw new Error(`${symbol} is on a dynamic-fee pool`);
  if (!Number.isInteger(pips) || pips < 0 || pips > 1_000_000) throw new Error(`Invalid pool fee: ${pips}`);
  return (BigInt(pips) + 99n) / 100n;
}

/** Promise.all that waits for every promise to settle before rejecting with the first failure. */
async function settleAll<const T extends readonly unknown[]>(promises: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(promises);
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

export async function readMarketSnapshot(
  client: PublicClient,
  d: SkateDeployment,
  market: SkateMarket,
): Promise<MarketSnapshot> {
  // On a mirror deployment the market trades through the mirror router: its mid is the market price (mainnet's, which
  // keeps moving while a stock feed is frozen) and the larger of its spreads stands in for the pool fee.
  const routed = !market.vault && !!d.mirrorRouter;
  const quote = routed
    ? await client.readContract({ address: d.mirrorRouter!, abi: mirrorRouterAbi, functionName: "quoteOf", args: [market.collateral.address] })
    : null;
  const spread = quote ? (quote.buySpread > quote.sellSpread ? quote.buySpread : quote.sellSpread) : 0n;
  const swapFeePips = market.vault ? 0 : quote ? Number((spread + 999_999_999_999n) / 1_000_000_000_000n) : market.pool.fee;
  const swapFeeBps = Number(poolFeePipsToBps(swapFeePips, market.symbol));
  // The block first: when the RPC is down, that's the one read that fails, and nothing else starts.
  const block = await client.getBlock();
  // Then the rest at once. A rejection waits for every sibling to settle, so none is left retrying behind a failed
  // snapshot when the caller tries again. The trims, the price guard and the open check may fail alone.
  // A vault market has no feed and no pool: its oracle reads the vault, and it trades at the vault's rate.
  const [raw, oraclePrice, feed, sqrtPriceX96, tradeFeeBps, trims, openCheck, guard] = await settleAll([
    client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "market", args: [market.id] }),
    client.readContract({ address: market.params.oracle, abi: oracleAbi, functionName: "price" }),
    market.vault
      ? Promise.resolve(null)
      : client.readContract({ address: market.collateral.feed, abi: feedAbi, functionName: "latestRoundData" }),
    market.vault || routed ? Promise.resolve(0n) : readPoolSqrtPrice(client, d, market.pool),
    d.accounts
      ? client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "feeBps", args: [market.id] })
      : Promise.resolve(0),
    readTrims(client, d, market).then(
      (t) => ({ trims: t, unknown: false }),
      () => ({ trims: null, unknown: true }),
    ),
    readOpenCheck(client, d, market),
    readGuard(client, d, market).catch(() => null),
  ]);
  const poolPrice = market.vault ? oraclePrice : quote ? quote.mid : sqrtPriceToOraclePrice(market, sqrtPriceX96);
  const priceUpdatedAt = feed ? feed[3] : block.timestamp;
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
    priceUpdatedAt: Number(priceUpdatedAt),
    priceStale: feedLooksStale(client.chain?.id, block.timestamp, priceUpdatedAt),
    openCheck,
    guard,
    swapFeeBps,
    swapFeePips,
    poolPrice,
    poolDeviationBps: priceDeviationBps(poolPrice, oraclePrice),
    tradeFeeBps: Number(tradeFeeBps),
    accountVersion: d.accounts?.version ?? null,
    trims: trims.trims,
    trimsUnknown: trims.unknown,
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
