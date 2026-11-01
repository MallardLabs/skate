import {
  AbiDecodingDataSizeTooSmallError,
  AbiDecodingZeroDataError,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  InternalRpcError,
  isHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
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
 * A collateral price older than this looks "frozen" on Robinhood Chain. Another chain has its own (chainProfile's
 * feedStaleAfterS: 6 hours on Base), which a snapshot carries as `feedStaleAfterS`: prefer that. Past its feed's 24 h
 * heartbeat and 2 h of grace, so a feed that stopped publishing. Only a hint for the app's notices: whether a position
 * may grow is the account factory's on-chain price guard (`openCheck`), which allows each feed its own heartbeat (a
 * day, or 100 hours for a stock over a long weekend). Market hours are not this: a closed stock market's price is just
 * as old as its last round, which the app takes from the session calendar.
 */
export const FEED_STALE_AFTER_S = chainProfile(robinhoodTestnet.id).feedStaleAfterS;

/** Whether a feed round published at `updatedAt` looks frozen at block time `now` on `chainId` (feedStaleAfterS). */
export function feedLooksStale(chainId: number | undefined, now: bigint, updatedAt: bigint): boolean {
  return Number(now - updatedAt) > chainProfile(chainId).feedStaleAfterS;
}

/**
 * Whether a position may grow on a market right now, per the account factory's `checkOpen` (the same check every open
 * and chunk fill runs on-chain): "ok"; "stale" when a feed is past its max age; "paused" when the collateral's issuer
 * paused its price (a corporate action); "unlisted" when skate9 has delisted the market; "pool" when the market's pool
 * trades more than the guard's premium under the oracle (PoolBelowOracle); "refused" for any other refusal the chain
 * gave (an oracle that can't price, say); "unknown" when the check couldn't be read at all (no revert came back).
 * Planning treats every answer but "ok" as shut to new money. Null when the deployment has no price guard to ask.
 */
export type OpenCheck = "ok" | "stale" | "paused" | "unlisted" | "pool" | "refused" | "unknown";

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

/** What a snapshot reads that needs no price: the market's totals, rates, fees, guard and trims. */
export interface MarketSnapshotBase {
  market: SkateMarket;
  /**
   * Timestamp of the block the snapshot read first. Its other reads are at the latest block, which may be a block or
   * two past it (readMarketSnapshot).
   */
  timestamp: bigint;
  /** Totals with interest accrued to `timestamp`, or to their own last update when that's later. */
  state: MarketState;
  borrowRatePerSecond: bigint;
  borrowApy: number;
  supplyApy: number;
  utilization: number;
  /** USDG available to borrow. */
  liquidity: bigint;
  /** Whether a position may grow right now (the factory's on-chain price guard), or null where there is none. */
  openCheck: OpenCheck | null;
  /** The market's price guard and chunk minimum, or null without one (or when `guardUnknown`). */
  guard: MarketGuard | null;
  /**
   * True when the factory has a guard to read and the read failed: `guard` is then null without meaning "none", so
   * whether the market keeps exchange hours is unknown. Whatever depends on the guard holds (planChunks refuses).
   */
  guardUnknown?: boolean;
  /**
   * The Uniswap pool's LP fee in whole bps, rounded up (0 for a vault market: deposits and redeems are free). Plan with
   * poolFeeBps (plan.ts), which takes `swapFeePips` when the snapshot has it.
   */
  swapFeeBps: number;
  /** The pool's LP fee as its key holds it, in pips (hundredths of a bip: 500 = 0.05%); 0 for a vault market. */
  swapFeePips?: number;
  /**
   * skate9's fee on each trade of a position held in a skate9 account, in bps: of what a buy puts in, of what a sale
   * brings back, and of collateral withdrawn (0 without accounts). The fee in force at `timestamp`.
   */
  tradeFeeBps: number;
  /**
   * A scheduled fee change on the current factory (its marketConfig): the fee, in bps, that applies from `nextFeeFrom`
   * (unix seconds). Both 0 when none is scheduled (and without accounts); null when the schedule couldn't be read
   * (absent: not read). A keeper fill on an account before v11 whose deadline reaches `nextFeeFrom` waits for it
   * (fillHeldForFeeRise); a v11 fill sizes on the order's own fee and needs neither (nextChunkSwapIn).
   */
  nextFeeBps?: number | null;
  nextFeeFrom?: number | null;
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
  /**
   * How old a collateral price may be on this snapshot's chain before it looks frozen (chainProfile's feedStaleAfterS:
   * 26 hours on Robinhood Chain, 6 on Base). Absent on a hand-made snapshot: Robinhood Chain's.
   */
  feedStaleAfterS?: number;
}

/**
 * A market with a price: its Morpho oracle answered and its feed could be read. What the planners take.
 * `readMarketSnapshot` may return an UnpricedMarketSnapshot instead: narrow with isPriced or requirePrice first.
 */
export interface MarketSnapshot extends MarketSnapshotBase {
  priceUnavailable?: false;
  /** Morpho oracle price, scaled 1e36 (decimals-adjusted). Never 0 on a snapshot readMarketSnapshot returns. */
  oraclePrice: bigint;
  priceUsd: number;
  /**
   * Collateral feed's last publish time (unix seconds), at most `timestamp` (a round newer than the snapshot's block
   * counts as published at it); the snapshot's own time for a vault market, always current.
   */
  priceUpdatedAt: number;
  /** True when the collateral price is past its feed's heartbeat (feedLooksStale): a notice hint, not market hours. */
  priceStale: boolean;
  /** The pool's current price in the oracle's units (0 if the pool doesn't exist; the oracle's for a vault market). */
  poolPrice: bigint;
  /** |pool / oracle − 1| in bps: how far the pool trades from the oracle before any trade of ours. */
  poolDeviationBps: number;
}

/**
 * Why a market has no price: its oracle's price() reverted (or had no code to answer), answered 0, or the collateral's
 * feed reverted (MorphoChainlinkOracleV2 reads it, so the oracle can't be trusted to price either).
 */
export type PriceError = "oracleReverted" | "oracleZero" | "feedReverted";

/**
 * A market whose oracle or feed can't price it (2026-10-29 final F-01). An account can't buy on it, but its owner can
 * still leave: by repaying from the wallet (planRepayClose), or by selling the whole position with skate9's fee taken
 * in collateral (planUnpricedClose). The price fields are null, so math on them fails to compile rather than divide by
 * a zero price; everything else reads as on a priced snapshot.
 */
export interface UnpricedMarketSnapshot extends MarketSnapshotBase {
  priceUnavailable: true;
  priceError: PriceError;
  oraclePrice: null;
  priceUsd: null;
  /** The feed's last publish time (at most `timestamp`) when it could be read (the oracle failed on its own), else null. */
  priceUpdatedAt: number | null;
  priceStale: true;
  /** The pool's price in the oracle's units, which still reads (0 for a vault market, priced only by its oracle). */
  poolPrice: bigint;
  poolDeviationBps: null;
}

/** What readMarketSnapshot returns: a market with a price, or one whose oracle or feed can't price it. */
export type AnyMarketSnapshot = MarketSnapshot | UnpricedMarketSnapshot;

/** Whether `s` has a price the planners can use. */
export const isPriced = (s: AnyMarketSnapshot): s is MarketSnapshot =>
  !s.priceUnavailable && typeof s.oraclePrice === "bigint" && s.oraclePrice > 0n;

/** Thrown by anything that needs a price on a market that has none: the oracle or its feed can't price it. */
export class PriceUnavailableError extends Error {
  constructor(readonly symbol: string) {
    super(`No oracle price for ${symbol} right now.`);
    this.name = "PriceUnavailableError";
  }
}

/** `s` as a priced snapshot, or a PriceUnavailableError (for callers that act only on markets with a price). */
export function requirePrice(s: AnyMarketSnapshot): MarketSnapshot {
  if (!isPriced(s)) throw new PriceUnavailableError(s.market.symbol);
  return s;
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

/** The block a read is at: latest when empty, which is what readMarketSnapshot passes (see there why). */
type At = { blockNumber?: bigint };

/**
 * Whether a failed read was the contract's answer (a revert, no code, or data that doesn't decode) rather than the
 * RPC's failure (a timeout, a refused request, the node's internal error), which a retry may fix.
 */
function contractFailed(err: unknown): boolean {
  if (err instanceof BaseError) {
    if (nodeFailed(err)) return false;
    return !!err.walk(
      (e) =>
        e instanceof ContractFunctionRevertedError ||
        e instanceof ContractFunctionZeroDataError ||
        e instanceof ExecutionRevertedError ||
        e instanceof AbiDecodingZeroDataError ||
        e instanceof AbiDecodingDataSizeTooSmallError,
    );
  }
  return err instanceof Error && /revert/i.test(err.message);
}

/**
 * Whether the node itself failed the call (JSON-RPC -32603, a provider's internal error), which viem 2.57 reports as a
 * revert with no data. A node that sends a real revert with that code says "revert" in it, or carries the revert's data.
 */
function nodeFailed(err: BaseError): boolean {
  const internal = err.walk((e) => (e as { code?: unknown }).code === InternalRpcError.code) as BaseError | null;
  if (!internal || /revert/i.test(internal.details ?? "")) return false;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  return !revertData(reverted?.raw);
}

/** Whether `raw` is data a contract reverted with: hex past "0x". A node's free-text `data` on an error isn't. */
function revertData(raw: string | undefined): boolean {
  return !!raw && raw !== "0x" && isHex(raw);
}

/**
 * Ask the factory whether a position may grow on `market` now; null when this factory has no price guard. A refusal
 * it names is its own state, and any other revert with data in it "refused": both are the chain's answer. A read that
 * failed without one is "unknown" (2026-10-29 final N-4). viem takes a node's internal error for a revert too, so a
 * revert with no data counts as unread, as the worker's openCheckAgain does. None is ever taken for "ok".
 */
async function readOpenCheck(client: PublicClient, d: SkateDeployment, market: SkateMarket, at: At): Promise<OpenCheck | null> {
  if (!d.accounts) return null;
  try {
    await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "checkOpen", args: [market.params], ...at });
    return "ok";
  } catch (err) {
    const reverted = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    if (!(reverted instanceof ContractFunctionRevertedError) || !revertData(reverted.raw)) return "unknown";
    const name = reverted.data?.errorName;
    if (name === "StalePrice") return "stale";
    if (name === "PricePaused") return "paused";
    if (name === "MarketNotListed") return "unlisted";
    if (name === "PoolBelowOracle") return "pool";
    return "refused";
  }
}

async function readGuard(client: PublicClient, d: SkateDeployment, market: SkateMarket, at: At): Promise<MarketGuard | null> {
  if (!d.accounts) return null;
  // guardOf's shape is the factory version's (v9 adds two flags), so read it with that version's ABI.
  const g = (await client.readContract({
    address: d.accounts.factory,
    abi: accountFactoryAbiFor(d.accounts.version) as typeof accountFactoryAbi,
    functionName: "guardOf",
    args: [market.id],
    ...at,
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
async function readTrims(client: PublicClient, d: SkateDeployment, market: SkateMarket, at: At): Promise<TrimParams | null> {
  if (!d.accounts) return null;
  const address = await client.readContract({
    address: d.accounts.factory,
    abi: accountFactoryAbi,
    functionName: "trimmerFor",
    args: [market.params],
    ...at,
  });
  const pinned = market.preLiquidation;
  if (address === ZERO) {
    if (pinned) throw new Error(`${market.symbol}: the factory names no trim contract, but the deployment pins ${pinned}`);
    return null;
  }
  if (!pinned || address.toLowerCase() !== pinned.toLowerCase()) {
    throw new Error(`${market.symbol}: trim contract ${address} isn't the one the deployment pins`);
  }
  const p = await client.readContract({ address: pinned, abi: preLiquidationAbi, functionName: "preLiquidationParams", ...at });
  return { address: pinned, preLltv: p.preLltv, preLCF1: p.preLCF1, preLCF2: p.preLCF2, preLIF1: p.preLIF1, preLIF2: p.preLIF2 };
}

/** The current factory's scheduled fee change (marketConfig): 0 and 0 when none, null when it couldn't be read. */
async function readFeeSchedule(
  client: PublicClient,
  d: SkateDeployment,
  market: SkateMarket,
  at: At,
): Promise<{ nextFeeBps: number | null; nextFeeFrom: number | null }> {
  if (!d.accounts) return { nextFeeBps: 0, nextFeeFrom: 0 };
  try {
    const c = await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "marketConfig", args: [market.id], ...at });
    return { nextFeeBps: Number(c[2]), nextFeeFrom: Number(c[3]) };
  } catch {
    return { nextFeeBps: null, nextFeeFrom: null };
  }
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

/**
 * A market's state at the latest block: totals, rates, fees, guard, trims and, when its oracle and feed can price it,
 * the price (a MarketSnapshot). When the oracle's price() or the feed's latestRoundData reverts, or the oracle answers
 * 0, the snapshot still comes back, as an UnpricedMarketSnapshot (`priceUnavailable`), so one broken market doesn't
 * hide the others' positions and its own price-free exits can be planned. Any other failure (the RPC's) rejects.
 *
 * It's timed by the block it reads first; the other reads are at the latest block, not pinned to that one. Behind a
 * load-balanced RPC, a backend a block behind the one that answered getBlock refuses a read pinned to it ("header not
 * found"), and on a chain with sub-second blocks that would fail snapshots often (2026-10-29 final review, N-7). So the
 * reads may see a block or two more, and the snapshot is kept consistent with that instead (D-12): the totals accrue to
 * the later of the block's time and their own last update, never back, and a feed round newer than the block counts as
 * published at the block's time, never in the future.
 */
export async function readMarketSnapshot(
  client: PublicClient,
  d: SkateDeployment,
  market: SkateMarket,
): Promise<AnyMarketSnapshot> {
  // On a mirror deployment the market trades through the mirror router: its mid is the market price (mainnet's, which
  // keeps moving while a stock feed is frozen) and the larger of its spreads stands in for the pool fee.
  const routed = !market.vault && !!d.mirrorRouter;
  if (!market.vault && !routed) poolFeePipsToBps(market.pool.fee, market.symbol);
  // The block first: when the RPC is down, that's the one read that fails, and nothing else starts. The reads after it
  // are at the latest block, not pinned to this one (see above).
  const block = await client.getBlock();
  const at: At = {};
  // Then the rest at once. A rejection waits for every sibling to settle, so none is left retrying behind a failed
  // snapshot when the caller tries again. The trims, the price guard, the open check and the fee schedule may fail
  // alone, and so may the oracle and the feed when the contract itself refuses (the price is then unavailable).
  // A vault market has no feed and no pool: its oracle reads the vault, and it trades at the vault's rate.
  const unavailable = (error: PriceError) => (err: unknown) => {
    if (contractFailed(err)) return { error };
    throw err;
  };
  const [quote, raw, priced, feed, sqrtPriceX96, tradeFeeBps, schedule, trims, openCheck, guard] = await settleAll([
    routed
      ? client.readContract({ address: d.mirrorRouter!, abi: mirrorRouterAbi, functionName: "quoteOf", args: [market.collateral.address], ...at })
      : Promise.resolve(null),
    client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "market", args: [market.id], ...at }),
    client
      .readContract({ address: market.params.oracle, abi: oracleAbi, functionName: "price", ...at })
      .then((price): { price: bigint } | { error: PriceError } => (price > 0n ? { price } : { error: "oracleZero" }), unavailable("oracleReverted")),
    market.vault
      ? Promise.resolve(null)
      : client
          .readContract({ address: market.collateral.feed, abi: feedAbi, functionName: "latestRoundData", ...at })
          .then((round): { updatedAt: bigint } | { error: PriceError } => ({ updatedAt: round[3] }), unavailable("feedReverted")),
    market.vault || routed ? Promise.resolve(0n) : readPoolSqrtPrice(client, d, market.pool, at.blockNumber),
    d.accounts
      ? client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "feeBps", args: [market.id], ...at })
      : Promise.resolve(0),
    readFeeSchedule(client, d, market, at),
    readTrims(client, d, market, at).then(
      (t) => ({ trims: t, unknown: false }),
      () => ({ trims: null, unknown: true }),
    ),
    readOpenCheck(client, d, market, at),
    readGuard(client, d, market, at).then(
      (g) => ({ guard: g, unknown: false }),
      () => ({ guard: null, unknown: true }),
    ),
  ]);
  const spread = quote ? (quote.buySpread > quote.sellSpread ? quote.buySpread : quote.sellSpread) : 0n;
  const swapFeePips = market.vault ? 0 : quote ? Number((spread + 999_999_999_999n) / 1_000_000_000_000n) : market.pool.fee;
  const swapFeeBps = Number(poolFeePipsToBps(swapFeePips, market.symbol));
  const stored = marketTuple(raw);
  const borrowRatePerSecond = await client.readContract({
    address: market.params.irm,
    abi: irmAbi,
    functionName: "borrowRateView",
    args: [market.params, stored],
    ...at,
  });
  // Read at a later block than `block`, the totals may already be past its time: accrue them from there, never back.
  const state = accrue(stored, borrowRatePerSecond, stored.lastUpdate > block.timestamp ? stored.lastUpdate : block.timestamp);
  const base: MarketSnapshotBase = {
    market,
    timestamp: block.timestamp,
    state,
    borrowRatePerSecond,
    borrowApy: rateToApy(borrowRatePerSecond),
    supplyApy: supplyApy(borrowRatePerSecond, state),
    utilization: utilization(state),
    liquidity: state.totalSupplyAssets - state.totalBorrowAssets,
    openCheck,
    guard: guard.guard,
    guardUnknown: guard.unknown,
    swapFeeBps,
    swapFeePips,
    tradeFeeBps: Number(tradeFeeBps),
    nextFeeBps: schedule.nextFeeBps,
    nextFeeFrom: schedule.nextFeeFrom,
    accountVersion: d.accounts?.version ?? null,
    trims: trims.trims,
    trimsUnknown: trims.unknown,
    feedStaleAfterS: chainProfile(client.chain?.id).feedStaleAfterS,
  };
  // A round published after `block` (the feed was read at a later one) counts as published at the block's time.
  const updatedAt = feed && "updatedAt" in feed ? (feed.updatedAt > block.timestamp ? block.timestamp : feed.updatedAt) : null;
  const pool = (oraclePrice: bigint) => (market.vault ? oraclePrice : quote ? quote.mid : sqrtPriceToOraclePrice(market, sqrtPriceX96));
  if ("error" in priced || (feed && "error" in feed)) {
    return {
      ...base,
      priceUnavailable: true,
      priceError: "error" in priced ? priced.error : (feed as { error: PriceError }).error,
      oraclePrice: null,
      priceUsd: null,
      priceUpdatedAt: updatedAt === null ? null : Number(updatedAt),
      priceStale: true,
      poolPrice: pool(0n),
      poolDeviationBps: null,
    };
  }
  const oraclePrice = priced.price;
  const poolPrice = pool(oraclePrice);
  const priceUpdatedAt = updatedAt ?? block.timestamp;
  return {
    ...base,
    oraclePrice,
    priceUsd: oraclePriceToUsd(market, oraclePrice),
    priceUpdatedAt: Number(priceUpdatedAt),
    priceStale: feedLooksStale(client.chain?.id, block.timestamp, priceUpdatedAt),
    poolPrice,
    poolDeviationBps: priceDeviationBps(poolPrice, oraclePrice),
  };
}

export interface UserPosition {
  collateral: bigint;
  borrowShares: bigint;
  /** Debt with interest accrued to the snapshot time, rounded up. */
  debt: bigint;
}

/** `user`'s position in `snap`'s market, its debt accrued to the snapshot's time (a market with no price too). */
export async function readPosition(
  client: PublicClient,
  d: SkateDeployment,
  snap: Pick<MarketSnapshotBase, "market" | "state">,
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
