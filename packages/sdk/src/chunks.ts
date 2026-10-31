import { decodeFunctionResult, encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { accountAbi, accountAbiFor, type AccountVersion } from "./abis";
import {
  encodeOpen,
  marketLeg,
  openVersion,
  routeTolerance,
  viaAccount,
  type AccountContext,
  type AccountOpenArgs,
  type SwapLeg,
  type TxRequest,
} from "./account";
import type { SkateDeployment, SkateMarket } from "./deployments";
import { BPS, collateralValue, leverageToBps, mulDivDown, mulDivUp, ORACLE_PRICE_SCALE, WAD } from "./math";
import {
  assertFreshPrice,
  feeRoundsUp,
  grossOfTradeFee,
  increaseSwapValue,
  poolFeeBps,
  protectionInputs,
  tradeFee,
  TRIM_LINE_MARGIN,
} from "./plan";
import { positionMetrics, type PositionMetrics } from "./position";
import { requirePrice, type MarketSnapshot, type MarketSnapshotBase, type UserPosition } from "./reads";
import { sessionTimeReached, type SessionCalendar } from "./session";
import {
  oracleAmountOut,
  oracleFloorX36,
  oracleMinOut,
  PriceDeviationError,
  shortfallBps,
  type Quoter,
} from "./swap";

/**
 * Chunks: a large open split into equal swaps a minute or more apart, so the pool can be pulled back to the oracle
 * between them (by arbitrage; on testnet, by skate9's market maker). The owner signs once: their transaction fills the
 * first chunk and leaves an order in their skate9 account, and skate9's keeper fills the rest within the order's
 * on-chain limits (contracts/src/SkateAccount.sol openChunked / fillChunk).
 *
 * Chunks only save money if the pool recovers between them. The saving here assumes it fully does, which is what the
 * keeper waits for before each fill.
 */

/** Offer chunks when they save at least this share of what's swapped (Pen: "Offered when chunks save at least 0.2%"). */
export const CHUNK_MIN_SAVING_BPS = 20;
/** Most chunks in one order (SkateAccountFactory.MAX_CHUNKS). */
export const MAX_CHUNKS = 120;
/**
 * Chunk counts beyond what an order needs to fill buy a better price, but cost time. Past this many, more chunks are
 * only added when the order couldn't fill otherwise.
 */
export const COMFORT_CHUNKS = 20;
/** Aim for chunks this far below the oracle beyond the pool fee, in bps. */
export const CHUNK_TARGET_IMPACT_BPS = 10;
/** Least seconds between fills; the keeper runs every minute (the account allows 30 at least). */
export const CHUNK_MIN_INTERVAL_S = 50;
/** An order left unfilled this long can only be ended (covers a weekend of frozen stock prices; the account allows a
 * week at most). On a stock market an order placed near a long closure lives longer (chunkOrderDeadline). */
export const CHUNK_ORDER_LIFETIME_S = 3 * 24 * 60 * 60;
/** The longest an order may live (SkateAccountFactory.MAX_ORDER_LIFETIME, every version with chunk orders). */
export const MAX_ORDER_LIFETIME_S = 7 * 24 * 60 * 60;
/** How often the keeper fills one account's order: it runs once a minute, one fill per account a run. */
export const CHUNK_FILL_EVERY_S = 60;
/**
 * Open session a stock market's order gets beyond what its chunks take: a trading day, for the keeper's waits after a
 * reopen (a fresh price, a pool pulled back to the oracle, the chain catching up).
 */
export const CHUNK_SESSION_MARGIN_S = 24 * 60 * 60;

/**
 * Why planChunks holds a stock market's chunks, with a short reason to show: its hours (the price guard or the
 * factory's calendar) couldn't be read ("unread"); the factory's calendar runs out before the chunks could fill
 * ("calendar"); or the market stays closed too long for them to fill within an order's lifetime ("closure").
 */
export class ChunksHeldError extends Error {
  constructor(readonly reason: "unread" | "calendar" | "closure") {
    super(
      reason === "unread"
        ? "Couldn't read this market's hours. Try again."
        : reason === "calendar"
          ? "Chunk orders here are paused until skate9 sets the next holiday calendar."
          : "The market is closed too long for chunks to finish. Try after it opens.",
    );
    this.name = "ChunksHeldError";
  }
}

/**
 * The order's LTV ceiling: a fill may leave the position at most this far (WAD) above the LTV the plan lands on, so a
 * price drop while the order fills stops it rather than piling on leverage. Never past CHUNK_LTV_MARGIN under the
 * point trims start (or under Morpho's liquidation line without trims).
 */
export const CHUNK_LTV_HEADROOM = 25_000_000_000_000_000n; // 2.5 LTV points
export const CHUNK_LTV_MARGIN = TRIM_LINE_MARGIN; // 0.5 LTV points
/** The least room an order's ceiling leaves above the worst it can land on; with less, the plan offers no chunks. */
export const CHUNK_LTV_MIN_HEADROOM = 5_000_000_000_000_000n; // 0.5 LTV points
/** The least oracle tolerance the account (v8) accepts for an order's fills (SkateAccountFactory.MIN_FILL_TOLERANCE_BPS). */
export const MIN_FILL_TOLERANCE_BPS = 10;

/** The later chunks: what the account reserves and the keeper fills (SkateAccount.ChunkParams). */
export interface ChunkParams {
  depositLoan: bigint;
  borrowAssets: bigint;
  chunks: number;
  maxOracleDeviationBps: number;
  minInterval: number;
  deadline: bigint;
  /** Highest LTV (WAD) a keeper fill may leave the position at. */
  maxLtv: bigint;
}

export interface ChunkPlan {
  /** Total chunks, the first included. */
  chunks: number;
  /** The first chunk, sent by the owner: same shape as an open, held to the order's ceiling (`rest.maxLtv`). */
  first: AccountOpenArgs & { maxLtv: bigint };
  /** The first chunk's on-chain oracle tolerance. */
  firstMaxLossBps: number;
  rest: ChunkParams;
  /** Loan token swapped in total, across every chunk (after skate9's fee). */
  totalIn: bigint;
  /** skate9's fee across every chunk, in loan token (borrowed on top of what's swapped). */
  skateFee: bigint;
  /** Collateral expected from one trade of `totalIn` now, and from the chunks if the pool recovers in between. */
  singleOut: bigint;
  chunkedOut: bigint;
  /** What chunks save over one trade, in loan token at the oracle price (0 if they don't). */
  saving: bigint;
  /** One trade's and one chunk's fill below the oracle, in bps (pool fee included). */
  singleDeviationBps: number;
  chunkDeviationBps: number;
  /** One trade would fill too far below the oracle to be allowed: only chunks are offered. */
  singleRefused: boolean;
  /** Whether to offer chunks at all: they save enough, or one trade is refused. */
  offer: boolean;
  /** Rough minutes until the last chunk fills. */
  minutes: number;
  /** The position once every chunk has filled (expected fills). */
  preview: { collateral: bigint; debt: bigint; metrics: PositionMetrics };
}

/**
 * Plan an open or increase to `targetLeverage` in chunks, alongside what one trade would do. Returns null when there
 * is nothing to buy. The chunk count scales with the order: enough that every chunk fills inside the oracle limit (with
 * room for slippage), and up to COMFORT_CHUNKS more to bring each chunk's price impact near CHUNK_TARGET_IMPACT_BPS.
 * At most MAX_CHUNKS (about two hours at a chunk a minute), and never below the market's minimum chunk size (null when
 * the order is too small for two chunks). Refuses (PriceDeviationError) only past that. Null for a vault market: its
 * vault fills any size at the same rate, so there is no price impact to spread out.
 */
export async function planChunks(p: {
  snap: MarketSnapshot;
  position: UserPosition;
  addCollateral?: bigint;
  addLoan?: bigint;
  targetLeverage: number;
  quoter: Quoter;
  slippageBps?: number;
  maxOracleDeviationBps?: number;
  deadlineSeconds?: number;
  /**
   * Cap the whole order's worst case at this share of the position's equity, in bps, as planIncrease does: both chunk
   * tolerances are tightened to fit, and planning refuses when even the expected fills can't. Default: no cap.
   */
  maxEquityLossBps?: number;
  /** As in planIncrease: how old a price may be (default: the factory's price guard). */
  maxStalenessSeconds?: number;
  /** skate9's fee on each trade, in bps (the snapshot's `tradeFeeBps`): every chunk pays it on what it puts in. */
  tradeFeeBps?: number;
  /** As in planIncrease: the account version, which rounds the fee (default: the snapshot's). */
  accountVersion?: AccountVersion;
  /**
   * The current factory's session calendar (readSessionCalendar). A stock market's order (its guard keeps exchange
   * hours) needs it: without it the chunks hold (ChunksHeldError "unread").
   */
  calendar?: SessionCalendar;
}): Promise<ChunkPlan | null> {
  const { position, quoter } = p;
  const snap = requirePrice(p.snap);
  // The same checks as every planner's protection settings.
  const inputs = protectionInputs(p);
  assertFreshPrice(snap, p);
  const m = snap.market;
  if (m.vault) return null;
  // Whether the market keeps exchange hours is in its guard: unread, the order's lifetime can't be sized
  // (2026-10-29 final F-06).
  if (snap.guardUnknown || (snap.guard?.session && !p.calendar)) throw new ChunksHeldError("unread");
  const addC = p.addCollateral ?? 0n;
  const addU = p.addLoan ?? 0n;
  const slip = BigInt(inputs.slippageBps);
  const maxDev = inputs.maxDeviationBps;
  const fee = poolFeeBps(snap);
  const poolBps = Number(fee);
  const L = leverageToBps(p.targetLeverage);
  if (L <= BPS) return null;

  // Same sizing as planIncrease: the USDG to swap so the whole position lands on L after pool fees. increaseSwapValue
  // is the value the swaps must deliver, after the pool's fee; what goes in to deliver it is that over (1 − fee), as
  // planIncrease asks the pool (quoteIn) for one trade. Chunks pay the fee but, the pool recovering between them, little
  // impact (2026-10-29 S-07: sized on the value, a 3x order landed near 2.991x on a 30 bp pool).
  const baseCollateral = position.collateral + addC;
  const V0 = collateralValue(baseCollateral, snap.oraclePrice);
  const eq = V0 - position.debt + addU;
  if (eq <= 0n) return null;
  const totalIn = mulDivUp(increaseSwapValue(L, eq, V0, fee), BPS, BPS - fee);
  if (totalIn === 0n) return null;
  // Each chunk pays skate9's fee on what it puts in, so the order borrows it on top: the chunks still swap totalIn.
  const feeBps = BigInt(inputs.tradeFeeBps);
  const up = feeRoundsUp(p.accountVersion ?? snap.accountVersion);
  const totalGross = grossOfTradeFee(totalIn, feeBps, up);
  if (totalGross <= addU) return null;
  const totalBorrow = totalGross - addU;

  const fair = (x: bigint) => oracleAmountOut(x, snap.oraclePrice, "buyCollateral");
  // Same on-chain limit as planIncrease's lossLimitBps: maxDev + slippage, capped so the whole order (totalIn) can't
  // lose more than maxEquityLossBps of equity. Under a cap the slippage folds into the floor, as in planIncrease.
  const swapLoss = maxDev + Number(slip);
  const limit = inputs.equityCap === undefined ? swapLoss : Math.min(swapLoss, Number((BigInt(inputs.equityCap) * eq) / totalIn));
  const budget = Math.min(maxDev, limit);
  const slipRoom = Math.min(Number(slip), limit - budget);
  const singleOut = await quoter.quote(m.pool, m.loan.address, totalIn);
  const singleDeviationBps = shortfallBps(fair(totalIn), singleOut, "received");

  // Price impact shrinks roughly with size, so this many chunks brings each near the target.
  // Price impact shrinks roughly in step with size, so this many chunks puts each where we want it.
  const impact = Math.max(0, singleDeviationBps - poolBps);
  // Impact a chunk can afford: the oracle limit less slippage, the pool fee and a margin for the pool not fully
  // recovering between chunks.
  const room = Math.max(budget - slipRoom - poolBps - 15, 10);
  const needed = Math.ceil(impact / room);
  const wanted = Math.min(Math.ceil(impact / CHUNK_TARGET_IMPACT_BPS), COMFORT_CHUNKS);
  // The account refuses chunks under the market's minimum, which caps how finely an order can be split.
  const minChunk = snap.guard?.minChunk ?? 0n;
  const cap = minChunk > 0n ? Number(totalGross / minChunk < BigInt(MAX_CHUNKS) ? totalGross / minChunk : BigInt(MAX_CHUNKS)) : MAX_CHUNKS;
  if (cap < 2) return null;
  let chunks = Math.min(cap, Math.max(2, needed, wanted));

  // Check the count against a real quote, and add chunks if impact doesn't scale down as cleanly as assumed.
  let perIn = totalIn / BigInt(chunks);
  let perOut = await quoter.quote(m.pool, m.loan.address, perIn);
  let chunkDeviationBps = shortfallBps(fair(perIn), perOut, "received");
  for (let tries = 0; chunkDeviationBps + slipRoom > budget && chunks < cap && tries < 4; tries++) {
    const over = Math.max(chunkDeviationBps - poolBps, 1) / room;
    chunks = Math.min(cap, Math.ceil(chunks * over * 1.1) + 1);
    perIn = totalIn / BigInt(chunks);
    perOut = await quoter.quote(m.pool, m.loan.address, perIn);
    chunkDeviationBps = shortfallBps(fair(perIn), perOut, "received");
  }
  if (chunkDeviationBps > budget) throw new PriceDeviationError(chunkDeviationBps, budget);
  const n = BigInt(chunks);
  const chunkedOut = perOut * n;
  const saving = chunkedOut > singleOut ? collateralValue(chunkedOut - singleOut, snap.oraclePrice) : 0n;
  const singleRefused = singleDeviationBps > budget;

  // First chunk: the collateral deposit, 1/n of the USDG deposit and 1/n of the borrow, less skate9's fee on them.
  // The borrow's share rounds up, so the first chunk is at least totalGross / n rounded down (never under the
  // market's minimum, which n was capped by) and the later ones still average at least that.
  const firstLoan = addU / n;
  const firstBorrow = totalBorrow - (totalBorrow * (n - 1n)) / n;
  const firstIn = firstLoan + firstBorrow - tradeFee(firstLoan + firstBorrow, feeBps, up);
  const firstOut = firstIn === perIn ? perOut : await quoter.quote(m.pool, m.loan.address, firstIn);
  const firstMaxLossBps = limit;
  const planned = (firstOut * (BPS - slip)) / BPS;
  const oracleMin = oracleMinOut(firstIn, snap.oraclePrice, "buyCollateral", firstMaxLossBps);
  if (firstOut < oracleMin) throw new PriceDeviationError(shortfallBps(fair(firstIn), firstOut, "received"), limit);
  const deadline = snap.timestamp + BigInt(inputs.deadlineSeconds);

  const collateral = baseCollateral + chunkedOut;
  const debt = position.debt + totalBorrow;
  const metrics = positionMetrics(m, { collateral, debt }, snap.oraclePrice);
  // The keeper picks the timing, so its fills get a tighter limit: this chunk's expected fill plus slippage, and never
  // under what the account accepts. A budget under that (a tight equity cap) gets no chunks rather than a looser limit.
  if (budget < MIN_FILL_TOLERANCE_BPS) return null;
  const restTolerance = Math.max(MIN_FILL_TOLERANCE_BPS, Math.min(budget, chunkDeviationBps + Number(slip) + 20));

  // The order's ceiling: some room above where the plan lands, but clear of trims (or liquidation). The account (v8)
  // refuses an order whose position sits over its ceiling with the first chunk in, or would with every later chunk
  // bought at the worst price its tolerance allows (SkateAccountFactory.checkOrderFits), so the room is measured from
  // the highest of those and where the plan lands. Unknown trims (a failed read) could put that line anywhere up to
  // the LLTV, so there's no ceiling to size.
  if (snap.trimsUnknown) throw new Error("Couldn't read this market's trims. Try again.");
  const line = snap.trims ? snap.trims.preLltv : m.params.lltv;
  const ltv = (d: bigint, v: bigint) => (v > 0n ? (d * WAD + v - 1n) / v : line);
  const landing = BigInt(Math.ceil(metrics.ltv * 1e6)) * 10n ** 12n;
  const firstValue = collateralValue(baseCollateral + firstOut, snap.oraclePrice);
  const restGross = totalGross - firstLoan - firstBorrow;
  // Less the factory's allowance for each fill's rounding: a loan unit and two collateral units' worth
  // (2026-10-29 final D-08).
  const slack = BigInt(chunks - 1) * ((2n * snap.oraclePrice) / ORACLE_PRICE_SCALE + 3n);
  const restWorst = ((restGross - tradeFee(restGross, feeBps, up)) * BigInt(10_000 - restTolerance)) / 10_000n;
  const restBought = restWorst > slack ? restWorst - slack : 0n;
  const afterFirst = ltv(position.debt + firstBorrow, firstValue);
  const worst = ltv(debt, firstValue + restBought);
  let floor = landing > afterFirst ? landing : afterFirst;
  if (worst > floor) floor = worst;
  const ceiling = line - CHUNK_LTV_MARGIN;
  const maxLtv = floor + CHUNK_LTV_HEADROOM < ceiling ? floor + CHUNK_LTV_HEADROOM : ceiling;
  if (maxLtv < floor + CHUNK_LTV_MIN_HEADROOM) throw new Error("Too close to the trim line to split into chunks");
  const orderDeadline = chunkOrderDeadline(Number(snap.timestamp), chunks - 1, snap.guard?.session ? p.calendar! : null);
  return {
    chunks,
    first: {
      equityCollateral: addC,
      equityLoan: firstLoan,
      borrowAssets: firstBorrow,
      minCollateralOut: planned > oracleMin ? planned : oracleMin,
      minPriceX36: oracleFloorX36(snap.oraclePrice, "buyCollateral", firstMaxLossBps),
      deadline,
      routeIn: firstIn,
      maxFeeBps: Number(feeBps),
      maxLtv,
    },
    firstMaxLossBps,
    rest: {
      depositLoan: addU - firstLoan,
      borrowAssets: totalBorrow - firstBorrow,
      chunks: chunks - 1,
      maxOracleDeviationBps: restTolerance,

      minInterval: CHUNK_MIN_INTERVAL_S,
      deadline: BigInt(orderDeadline),
      maxLtv,
    },
    totalIn,
    skateFee: totalGross - totalIn,
    singleOut,
    chunkedOut,
    saving,
    singleDeviationBps,
    chunkDeviationBps,
    singleRefused,
    offer: singleRefused || saving * BPS >= totalIn * BigInt(CHUNK_MIN_SAVING_BPS),
    minutes: chunks - 1,
    preview: { collateral, debt, metrics },
  };
}

/**
 * When an order placed at `now` with `fills` keeper fills to come should end: CHUNK_ORDER_LIFETIME_S from now, and on a
 * stock market (`calendar`) at least until its fills and CHUNK_SESSION_MARGIN_S have had open session, within the
 * factory's 7 days and its calendar (2026-10-29 final F-05: an order placed before a long weekend or Christmas expired
 * inside the closure with only its first chunk filled). Throws ChunksHeldError when the session can't fit the fills.
 */
export function chunkOrderDeadline(now: number, fills: number, calendar: SessionCalendar | null): number {
  const usual = now + CHUNK_ORDER_LIFETIME_S;
  if (!calendar) return usual;
  const need = fills * CHUNK_FILL_EVERY_S;
  // Where the fills would finish if the calendar didn't run out, then whether it does first.
  const finished = sessionTimeReached(now, need, { ...calendar, calendarEnd: null }, now + MAX_ORDER_LIFETIME_S);
  if (finished === null) throw new ChunksHeldError("closure");
  if (calendar.calendarEnd !== null && finished > calendar.calendarEnd) throw new ChunksHeldError("calendar");
  const cap = Math.min(now + MAX_ORDER_LIFETIME_S, calendar.calendarEnd ?? Number.POSITIVE_INFINITY);
  const room = sessionTimeReached(now, need + CHUNK_SESSION_MARGIN_S, calendar, cap) ?? cap;
  return Math.min(Math.max(usual, room), cap);
}

/**
 * The owner's transaction: fill the first chunk and place the order (deploying the account if needed). On v9 the
 * first chunk's LTV ceiling is the order's: the order can't be placed with the first chunk above it anyway.
 */
export function accountOpenChunkedTx(ctx: AccountContext, plan: ChunkPlan, leg?: SwapLeg): TxRequest {
  const { deployment: d, market: m, account } = ctx;
  const a = plan.first;
  const version = openVersion(d, account, true);
  const swap =
    leg ??
    marketLeg(d, m, m.loan.address, account.address, { minAmountOut: a.minCollateralOut, minPriceX36: a.minPriceX36, deadline: a.deadline }, a.routeIn, version);
  const rest = {
    depositLoan: plan.rest.depositLoan,
    borrowAssets: plan.rest.borrowAssets,
    chunks: plan.rest.chunks,
    maxOracleDeviationBps: routeTolerance(m, plan.rest.maxOracleDeviationBps, "buy"),
    minInterval: plan.rest.minInterval,
    deadline: Number(plan.rest.deadline),
    maxLtv: plan.rest.maxLtv,
  };
  const first = { ...a, maxLtv: plan.rest.maxLtv };
  return viaAccount(d, account, encodeOpen(version, m, first, routeTolerance(m, plan.firstMaxLossBps, "buy"), swap, rest));
}

/** Stop an order: what's filled stays, the unused deposit comes back. */
export function cancelOrderTx(account: Address, market: SkateMarket): TxRequest {
  return { to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "cancelOrder", args: [market.id] }) };
}

/** A live chunk order, as the account stores it. */
export interface ChunkOrder {
  market: SkateMarket;
  loanLeft: bigint;
  borrowLeft: bigint;
  chunksLeft: number;
  chunksTotal: number;
  maxOracleDeviationBps: number;
  minInterval: number;
  /** Unix seconds of the last fill (the first chunk's, at placement). */
  lastFill: number;
  deadline: number;
  /** Highest LTV (WAD) a fill may leave the position at; 0 on an older account version without the ceiling. */
  maxLtv: bigint;
  /**
   * skate9's fee when the order was placed: no fill pays more (v8 on). v7.1 orders have no cap of their own, so they
   * read MAX_FEE_BPS, which leaves the fee in force to apply.
   */
  feeBps: number;
  /** v9: the position's collateral after the last fill. Less at the next fill (a trim or a liquidation) ends the order. */
  collateralAfter?: bigint;
  /** v9: the factory's price guard the order was placed under (its guardAt index + 1); fills must pass it too. */
  guard?: number;
  /** The account's version, when the order was read with it (decodeLiveOrders, readOrders): v9 rounds fees up. */
  version?: AccountVersion;
}

/** The most skate9 fee any account factory charges (SkateAccountFactory.MAX_FEE_BPS). */
export const MAX_FEE_BPS = 100;

type RawOrder = {
  loanLeft: bigint;
  borrowLeft: bigint;
  chunksLeft: number;
  chunksTotal: number;
  maxOracleDeviationBps: number;
  minInterval: number;
  lastFill: number;
  deadline: number;
  maxLtv: bigint;
  feeBps?: number;
  collateralAfter?: bigint;
  guard?: number;
};

/** liveOrders' (ids, orders), any version, as ChunkOrders for markets this deployment lists (others are skipped). */
function toChunkOrders(
  d: Pick<SkateDeployment, "markets">,
  version: AccountVersion,
  ids: readonly Hex[],
  orders: readonly RawOrder[],
): ChunkOrder[] {
  const out: ChunkOrder[] = [];
  ids.forEach((id, i) => {
    const market = d.markets.find((m) => m.id.toLowerCase() === id.toLowerCase());
    const o = orders[i];
    if (!market || !o) return;
    out.push({
      market,
      loanLeft: o.loanLeft,
      borrowLeft: o.borrowLeft,
      chunksLeft: Number(o.chunksLeft),
      chunksTotal: Number(o.chunksTotal),
      maxOracleDeviationBps: Number(o.maxOracleDeviationBps),
      minInterval: Number(o.minInterval),
      lastFill: Number(o.lastFill),
      deadline: Number(o.deadline),
      maxLtv: o.maxLtv,
      feeBps: o.feeBps === undefined ? MAX_FEE_BPS : Number(o.feeBps),
      ...(o.collateralAfter !== undefined && { collateralAfter: o.collateralAfter, guard: Number(o.guard) }),
      version,
    });
  });
  return out;
}

/**
 * A `version` account's liveOrders() return data (from eth_call, or a multicall with liveOrdersAbiFor) as ChunkOrders,
 * for markets this deployment lists. Throws when the data isn't that version's shape.
 */
export function decodeLiveOrders(version: AccountVersion, raw: Hex, d: Pick<SkateDeployment, "markets">): ChunkOrder[] {
  const [ids, orders] = decodeFunctionResult({ abi: accountAbiFor(version) as typeof accountAbi, functionName: "liveOrders", data: raw });
  return toChunkOrders(d, version, ids, orders as readonly RawOrder[]);
}

/**
 * A `version` account's liveOrders() result as a multicall decodes it with liveOrdersAbiFor(version), as ChunkOrders
 * for markets this deployment lists. Only that version's ABI decodes its answer: v9's can't read a v8 account's.
 */
export const chunkOrdersFrom = (
  version: AccountVersion,
  result: readonly [readonly Hex[], readonly unknown[]],
  d: Pick<SkateDeployment, "markets">,
): ChunkOrder[] => toChunkOrders(d, version, result[0], result[1] as readonly RawOrder[]);

/**
 * The account's live orders, for markets this deployment knows, read with its version's ABI (default: the
 * deployment's current version). Empty for an undeployed account.
 */
export async function readOrders(
  client: PublicClient,
  d: SkateDeployment,
  account: Address,
  version: AccountVersion | undefined = d.accounts?.version,
): Promise<ChunkOrder[]> {
  if (version === undefined) return [];
  const code = await client.getCode({ address: account });
  if (!code || code === "0x") return [];
  const [ids, orders] = await client.readContract({
    address: account,
    abi: accountAbiFor(version) as typeof accountAbi,
    functionName: "liveOrders",
  });
  return toChunkOrders(d, version, ids, orders as readonly RawOrder[]);
}

/** The next chunk's amounts, exactly as SkateAccount.fillChunk splits what's left. */
export function nextChunk(o: Pick<ChunkOrder, "loanLeft" | "borrowLeft" | "chunksLeft">): { loanIn: bigint; borrow: bigint } {
  const n = BigInt(o.chunksLeft);
  if (n === 0n) return { loanIn: 0n, borrow: 0n };
  return n === 1n ? { loanIn: o.loanLeft, borrow: o.borrowLeft } : { loanIn: o.loanLeft / n, borrow: o.borrowLeft / n };
}

/** What a keeper fill sizes skate9's fee on: the fee in force and any scheduled change (a snapshot carries both). */
export type FillFeeTerms = Pick<MarketSnapshotBase, "tradeFeeBps" | "nextFeeBps" | "nextFeeFrom">;

/**
 * From v11 an account floors a buy on what its route kept, held to no less than the loan token put in less the fee at
 * the order's cap (SkateAccount._buy, _swap). A fill sized on that fee swaps exactly it, so that's what the keeper
 * plans with. Before v11 the floor is on all the account sent.
 */
const SIZES_ON_CAP_FROM_VERSION = 11;

const capped = (o: { feeBps?: number }, bps: bigint) => (o.feeBps !== undefined && BigInt(o.feeBps) < bps ? BigInt(o.feeBps) : bps);

/**
 * The fee, capped at the order's own, a scheduled rise makes a fill pay if it lands by `deadline`, when that's more
 * than it pays now; null when no such rise is due (none scheduled, a schedule that couldn't be read, one already in
 * force, or one past the order's cap either way). Only increases are scheduled: a cut applies at once.
 */
function riseByDeadline(o: { feeBps?: number }, fee: FillFeeTerms, deadline: number | bigint): bigint | null {
  const { nextFeeBps: next, nextFeeFrom: from } = fee;
  if (next == null || from == null || from <= 0 || BigInt(from) > BigInt(deadline)) return null;
  const rise = capped(o, BigInt(next));
  return rise > capped(o, BigInt(fee.tradeFeeBps)) ? rise : null;
}

/**
 * Whether a fill on an account before v11 waits for a scheduled fee rise due by its `deadline` (2026-10-29 final
 * review, N-3). Such an account floors the buy on all it sent: sized on today's fee and landing after the rise, it sends
 * less than the route settles and reverts; sized on the rise and landing first, the surplus that comes back still counts
 * toward the floor, which is then short by the fee's difference. So the keeper holds it until the rise is in force.
 * A v11 fill sizes on the order's own fee (fillFeeBps), which no rise passes, so it never waits.
 */
export function fillHeldForFeeRise(o: { feeBps?: number; version?: AccountVersion }, fee: FillFeeTerms, deadline: number | bigint): boolean {
  return (o.version ?? 0) < SIZES_ON_CAP_FROM_VERSION && riseByDeadline(o, fee, deadline) !== null;
}

/**
 * The fee, in bps, a fill sizes its exact settle on. On a v11 account, the order's own (at most MAX_FEE_BPS, as the
 * account caps it), whatever the fee in force (2026-10-29 final, round 3): the account floors the buy on what's left
 * after the fee at that cap and holds what the route kept to no less, so a route planned on it swaps exactly that.
 * Planned on a lower fee in force (after a cut), the route swaps more than the floor counts: loan token anyone parks in
 * the router then comes back with the leftover, the account takes the route as having kept only the floor, and the
 * premium ceiling tightens by the fee's difference, enough to revert a fill near it. On the cap, whatever the fill pays
 * under it (a cut, or a rise that hasn't reached it) comes back and goes to the owner, and a rise never passes it.
 * Before v11 (or for an order without a fee) the fee in force, never past the order's cap: such a fill waits while a
 * rise is due instead (fillHeldForFeeRise). A v11 account without an order fee takes a scheduled rise due by `deadline`.
 */
export function fillFeeBps(o: { feeBps?: number; version?: AccountVersion }, fee: number | bigint | FillFeeTerms, deadline?: number | bigint): bigint {
  const onCap = (o.version ?? 0) >= SIZES_ON_CAP_FROM_VERSION;
  if (onCap && o.feeBps !== undefined) return BigInt(Math.min(o.feeBps, MAX_FEE_BPS));
  if (typeof fee !== "object") return capped(o, BigInt(fee));
  if (deadline === undefined) throw new Error("A fill sized on the fee schedule needs its deadline");
  const rise = onCap ? riseByDeadline(o, fee, deadline) : null;
  return rise ?? capped(o, BigInt(fee.tradeFeeBps));
}

/**
 * What the next chunk actually swaps: its loan token put in, less skate9's fee at fillFeeBps. On a v11 account that's
 * the order's own fee, whatever the market's; before v11 the market's (pass the snapshot and the fill's deadline, and
 * check fillHeldForFeeRise first), or the order's own if that's lower (a fill never pays more than its first chunk).
 * Quote and route the fill on this amount. A bare number is the fee in force alone.
 */
export function nextChunkSwapIn(
  o: Pick<ChunkOrder, "loanLeft" | "borrowLeft" | "chunksLeft"> & { feeBps?: number; version?: AccountVersion },
  fee: number | bigint | FillFeeTerms,
  deadline?: number | bigint,
): bigint {
  const { loanIn, borrow } = nextChunk(o);
  return loanIn + borrow - tradeFee(loanIn + borrow, fillFeeBps(o, fee, deadline), feeRoundsUp(o.version));
}


/** The keeper's fill: the next chunk through `leg`, with `minCollateralOut` from its own quote. */
export function fillChunkTx(account: Address, market: SkateMarket, minCollateralOut: bigint, leg: SwapLeg): TxRequest {
  return {
    to: account,
    data: encodeFunctionData({ abi: accountAbi, functionName: "fillChunk", args: [market.id, minCollateralOut, leg] }),
  };
}

/** Collateral worth `loan` USDG at the oracle, for sizing a minimum against a quote. */
export const collateralFor = (loan: bigint, oraclePrice: bigint) => mulDivDown(loan, ORACLE_PRICE_SCALE, oraclePrice);

