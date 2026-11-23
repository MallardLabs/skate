import {
  accountAbi,
  accountFactoryAbi,
  chunkOrdersFrom,
  deployments,
  fillChunkTx,
  fillHeldForFeeRise,
  isPriced,
  liveOrdersAbiFor,
  marketKey,
  marketLeg,
  marketQuoter,
  morphoAbi,
  nextChunk,
  nextChunkSwapIn,
  oracleAmountOut,
  oracleFloorX36,
  poolFeeBps,
  readMarketSnapshot,
  toAssetsUp,
  TRIM_LINE_MARGIN,
  type AccountsDeployment,
  type AccountVersion,
  type AnyMarketSnapshot,
  type ChunkOrder,
  type MarketSnapshot,
  type OpenCheck,
  type Quoter,
  type SkateDeployment,
  type SkateMarket,
  type SwapLeg,
} from '@skate/sdk';
import { BaseError, encodeFunctionData, toFunctionSelector, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import type { Env } from '../env';
import { shortError } from '../keeper/chain';
import { chainAlerts, chainSigningSender, chainStore, chainTag, ROBINHOOD_TESTNET, type KeeperChain } from '../keeper/chains';
import { alertOperator, eth, KEEPER_ETH_FLOOR_WEI, type OpsAlert } from '../keeper/ops';
import { keeperAccount } from '../keeper/run';
import { NonceError, receiptWait, SendUnknownError, type SendKind } from '../keeper/send';
import { keeperStore, nextEntry, rotateStart, type KeeperStore } from '../state';
import { readHeads, sequencerGate } from './sequencer';

/**
 * Chunk filler: every minute, after the price keeper has pulled the pools back to the oracle, fill the next chunk of
 * every live order whose wait is over, whose market's price passes the factory's guard, whose pool has recovered and
 * whose fill stays under the order's LTV ceiling and the market's trim line. Each fill is bounded on-chain by the
 * order's own oracle tolerance and ceiling (SkateAccount.fillChunk); this side only picks when and how, and never
 * takes a quote far under the oracle. Orders past their deadline are ended, and so are orders the fill would end (a
 * delisted market; on v9 a position a trim or liquidation took collateral from; before v9 a position that's gone),
 * through a leg that can't buy anything, which returns the unused deposit to the owner.
 *
 * The factory's order set is read from the account the last run couldn't finish (cursor in KEEPER KV when bound), a
 * page at a time while READ_BUDGET_MS lasts, from the set's end backwards; a page that can't be read is read again next
 * run. Each page's accounts are checked against the factory (isAccount) and their orders read with their version's
 * ABI. Older versions' factories are read for past-deadline orders only (expireOrder is anyone's call), in the read
 * time left, from a cursor of their own. The past-deadline orders go out first, EXPIRIES_PER_RUN a run, the longest past
 * it first; due fills then go out longest-waiting first, one per account a run, until RUN_BUDGET_MS, so no group of
 * orders can take every run's fills.
 *
 * Fills pause while the sequencer is down and for an hour after it resumes (./sequencer.ts), on a market that keeps
 * exchange hours while the v9 factory says its session is closed, and on Base from the Friday evening its stock feeds
 * stop until that close (weekendFeedsStopped); expiries still run. A fill on an account before v11 also waits while a
 * scheduled fee rise could come before it lands (planFill). Nothing is sent when the filler's ETH is under
 * KEEPER_ETH_FLOOR_WEI, so the feeds and trims keep their gas, and no fill when the fill key (KEEPER_FILL_PK, else
 * KEEPER_PK) isn't the factory's keeper or has code (v9 accepts only a plain address).
 *
 * Orders are cheap to place (a first chunk can be a few wei of collateral), so an order costs the run as little as
 * possible until it looks fillable: each market's snapshot is read once a run (and once more if that fails, which
 * only makes its orders wait), an order the position can't back waits without a quote, an order that waits on its own
 * terms (its LTV ceiling or oracle tolerance) is skipped for WAIT_BACKOFF_S, doubling each time in a row up to
 * BACKOFF_S, and an order whose fill failed is skipped for BACKOFF_S. A nonce the chain refused twice only waits, and
 * so does a send that may have landed (keeper/send.ts SendUnknownError).
 *
 * It runs on each chain it's given (keeper/chains.ts): Robinhood Chain testnet in the keeper chain, Base Sepolia in the
 * mirror chain, each with its own deployment, signing RPC, sequencer gate and KEEPER KV keys.
 */

/** Fill only once the pool is back within this many bps of the oracle. */
const RECOVERED_BPS = 15n;
/** Slippage allowed against the keeper's own quote. */
const SLIPPAGE_BPS = 30n;
const RECEIPT_TIMEOUT_MS = 20_000;
/** Stop sending fills this long into a run; the rest wait for the next minute. */
const RUN_BUDGET_MS = 30_000;
/** Stop reading the order set this long into a run, leaving the rest of the budget for sending. */
const READ_BUDGET_MS = 10_000;
/** Accounts per page of the factory's order set. */
const PAGE = 200;
/** Multicall calldata per eth_call: a few hundred position reads to a subrequest. */
const MULTICALL_BYTES = 32_768;
/**
 * A place in the current factory's order set (an index from its start, not a page), which the scan reads from its end
 * backwards: see runChunks. v2 held a place read forwards.
 */
const START_KEY = 'chunks:start:v3';
/** The same into the older factories' order sets, end to end (the previous one first). */
const OLDER_START_KEY = 'chunks:olderStart:v1';
/** Past-deadline orders ended a run, before the fills: enough to keep them moving, too few to hold the fills up. */
const EXPIRIES_PER_RUN = 3;
/** After a failed fill or expiry, skip that order this long; also the longest a waiting order is skipped. */
export const BACKOFF_S = 15 * 60;
/** An order that waits on its own terms is skipped this long, doubling each time in a row. */
export const WAIT_BACKOFF_S = 2 * 60;
const BACKOFF_KEY = 'chunks:backoff:v2';
/** Fills per account a run, so orders on several markets in one account can't take the run. */
const FILLS_PER_ACCOUNT = 1;
/** Older factories whose accounts' orders can be read (accountAbiFor): from v7 on. */
const ORDERS_FROM_VERSION = 7;
/** Factories with checkFill: from v11 on (v10 and older have none). */
const CHECK_FILL_FROM_VERSION = 11;
/** How long a fill's route may wait to land (its leg's deadline), from the block the run read. */
const FILL_DEADLINE_S = 300n;
/** The factory's SessionClosed() error, as a fill's estimate reverts with it. */
const SESSION_CLOSED = toFunctionSelector('SessionClosed()');
const WAD = 10n ** 18n;
const ORACLE_PRICE_SCALE = 10n ** 36n;

/** The leg of a fill that ends its order: it never reaches the route, and couldn't buy anything if it did. */
export const NO_ROUTE: SwapLeg = { target: zeroAddress, spender: zeroAddress, prefund: false, data: '0x' };

export interface ChunkAction {
  account: Address;
  /** The market's key (marketKey): its symbol, or e.g. "NVDA-galaxy" where markets share a collateral. */
  symbol: string;
  action: 'filled' | 'expired' | 'waiting' | 'failed';
  chunk?: string;
  reason?: string;
  txHash?: Hex;
}

export interface ChunksOptions {
  /** The chain to fill on (default Robinhood Chain testnet). */
  chain?: KeeperChain;
  /** Overrides the SDK's deployment on that chain (tests). */
  deployment?: SkateDeployment;
  /** Unix ms the minute's whole chain must be done by: the run's budgets end no later. */
  deadline?: number;
}

/**
 * The key chunk fills are sent from on Robinhood Chain testnet: KEEPER_FILL_PK, else KEEPER_PK (the factory's keeper
 * must be its address). Each chain names its own (keeper/chains.ts).
 */
export function fillKey(env: Pick<Env, 'KEEPER_FILL_PK' | 'KEEPER_PK'>): Hex | null {
  return ROBINHOOD_TESTNET.fillKey(env as Env);
}

/** An account with live orders: its version, its orders (null when unreadable), and where it sits in the order set. */
interface Entry {
  account: Address;
  version: AccountVersion;
  orders: ChunkOrder[] | null;
  /** The current factory's accounts only: how far from the run's first account (others are only expired). */
  offset?: number;
}

interface Task {
  e: Entry;
  o: ChunkOrder;
  key: string;
  chunk: string;
  /** Seconds since the order's next chunk became due. */
  late: number;
}

export async function runChunks(env: Env, opts: ChunksOptions = {}): Promise<ChunkAction[]> {
  const chain = opts.chain ?? ROBINHOOD_TESTNET;
  const tag = chainTag('chunks', chain);
  const d: SkateDeployment | undefined = opts.deployment ?? deployments[chain.id];
  const pk = chain.fillKey(env);
  if (!d?.accounts || !pk) return [];
  const filler = keeperAccount(pk);
  const { client, send: sendTx } = chainSigningSender(env, filler, chain);
  const store = chainStore(keeperStore(env), chain);
  const started = Date.now();
  const end = Math.min(started + RUN_BUDGET_MS, opts.deadline ?? Infinity);
  const readEnd = Math.min(started + READ_BUDGET_MS, end);
  const overBudget = () => Date.now() > end;
  const current = d.accounts;

  // The sequencer check runs even with no orders, so an outage and its end are always recorded. It takes every
  // configured RPC's head; the chain's time for deadlines comes from the RPC the keeper sends through.
  const [block, heads] = await Promise.all([client.getBlock(), readHeads(env, chain)]);
  const now = Number(block.timestamp);
  const gate = await sequencerGate(store, heads, Date.now());
  if (gate.down) console.log(`${tag} no fills (${gate.reason}); expiries only`);

  // Who fills: the factory's keeper, an address with no code (v9 accepts nothing else), with ETH above the floor.
  const [keeperOf, code, balance, sessionClosed, calendarEnd] = await Promise.all([
    client.readContract({ address: current.factory, abi: accountFactoryAbi, functionName: 'keeper' }).catch(() => null),
    client.getCode({ address: filler.address }).catch(() => undefined),
    client.getBalance({ address: filler.address }).catch(() => null),
    current.version >= 9
      ? client.readContract({ address: current.factory, abi: accountFactoryAbi, functionName: 'sessionClosed' }).catch(() => null)
      : Promise.resolve(false),
    current.version >= 10
      ? client.readContract({ address: current.factory, abi: accountFactoryAbi, functionName: 'calendarEnd' }).catch(() => null)
      : Promise.resolve(undefined),
  ]);
  const calendar = calendarEnd === undefined ? null : calendarAlert(calendarEnd, now);
  if (calendar) await alertOperator(env, store, chainAlerts(chain, [calendar]));
  if (balance === null || balance < KEEPER_ETH_FLOOR_WEI) {
    const text = balance === null ? "Chunk fills stopped: the keeper's ETH can't be read." : `Chunk fills stopped: the keeper has ${eth(balance)} ETH.`;
    await alertOperator(env, store, chainAlerts(chain, [{ key: 'chunks:eth', text }]));
    return [];
  }
  const feedsStopped = weekendFeedsStopped(chain, now);
  let fillsOff: string | null = null;
  if (keeperOf === null || keeperOf.toLowerCase() !== filler.address.toLowerCase()) {
    fillsOff = 'fill key not the keeper';
    console.error(`${tag} ${filler.address} isn't the factory's keeper (${keeperOf ?? 'unreadable'}); no fills`);
  } else if (code && code !== '0x') {
    fillsOff = 'fill key has code';
    console.error(`${tag} ${filler.address} has code, which v9 refuses as a filler; no fills`);
  }

  const send = async (to: Address, data: Hex, kind: SendKind): Promise<Hex> => {
    const hash = await sendTx(to, data, kind);
    const r = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, end) });
    if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
    return hash;
  };

  const backoff = pruneBackoff((await store.get<Backoff>(BACKOFF_KEY)) ?? {}, now);
  const backoffBefore = JSON.stringify(backoff);
  const actions: ChunkAction[] = [];

  // The current factory's order set, from the cursor, a page at a time while the read budget lasts.
  const count = Number(
    await client.readContract({ address: current.factory, abi: accountFactoryAbi, functionName: 'ordersCount' }).catch((err) => {
      console.error('[chunks] order count unreadable:', shortError(err));
      return 0n;
    }),
  );
  // The set is read from its end backwards, and the cursor is a place in it. The factory fills the gap an account leaves
  // with its last one (EnumerableSet's swap-and-pop), so accounts only ever move towards the start: one this pass hasn't
  // read yet can't move behind where it stopped. Read forwards, the last account could move in front of the cursor and
  // wait a whole pass more (2026-10-29 audit, S-04). Accounts added since the pass began are read in the next one.
  // Within the run, offsets and `first` count from the end (`at` turns one into a place in the set).
  const saved = await store.get<number>(START_KEY);
  const at = (q: number) => count - 1 - q;
  const first = Number.isInteger(saved) && saved! >= 0 && saved! < count ? at(saved!) : 0;
  const read = await readOrderSets(client, d, count > 0 ? [{ f: current, count }] : [], first, readEnd, true);
  const entries: Entry[] = [...read.entries];
  // Older versions' orders, for their deadlines only, with the read time left.
  entries.push(...(await readOlderOrders(client, d, store, readEnd)));

  const expiries: Task[] = [];
  const due: Task[] = [];
  for (const e of entries) {
    if (!e.orders) {
      actions.push({ account: e.account, symbol: '?', action: 'failed', reason: 'orders unreadable' });
      continue;
    }
    for (const o of e.orders) {
      const chunk = `${o.chunksTotal - o.chunksLeft + 1}/${o.chunksTotal}`;
      const t: Task = { e, o, key: backoffKey(e.account, o.market.id), chunk, late: now - (o.lastFill + o.minInterval) };
      if (backingOff(backoff, t.key, now)) actions.push(waiting(t, 'backing off'));
      else if (now > o.deadline) expiries.push(t);
      else if (e.offset === undefined) continue;
      else if (t.late < 0) actions.push(waiting(t, 'interval'));
      else due.push(t);
    }
  }

  // Where the next run starts: the first account of the current factory this one couldn't finish, a due fill the budget
  // didn't reach. That's the account it started on only when the run got to it (its page failed, or its sends took the
  // budget); otherwise other accounts' sends spent the budget, and it stays first.
  let unfinished: number | null = null;
  let startReached = read.failed && read.read === 0;
  const leftForLater = (t: Task) => {
    if (t.e.offset !== undefined) unfinished = Math.min(unfinished ?? Infinity, t.e.offset);
  };
  const reach = (t: Task) => {
    if (t.e.offset === 0) startReached = true;
  };
  const failed = (t: Task, err: unknown) => {
    if (err instanceof NonceError) {
      actions.push(waiting(t, 'nonce refused'));
      return;
    }
    // The send may have landed: the next run reads what the order holds then, and fills or ends it from there.
    if (err instanceof SendUnknownError) {
      actions.push(waiting(t, 'send unknown'));
      return;
    }
    // The session closed (or the calendar ran out) between the run's read and the fill: a closed market's wait, not a
    // failure's backoff; the next run reads sessionClosed and holds the fill until it opens.
    if (revertedWith(err, SESSION_CLOSED)) {
      strike(backoff, t.key, now);
      actions.push(waiting(t, 'market closed'));
      return;
    }
    strike(backoff, t.key, now, true);
    actions.push({ account: t.e.account, symbol: marketKey(t.o.market), action: 'failed', chunk: t.chunk, reason: shortError(err) });
  };

  // Past-deadline orders, the longest past it first, EXPIRIES_PER_RUN a run. Anyone may end them, and one costs little to
  // place (a deadline a second away), so a flood of them can't hold the fills up or spend more than a few sends' gas a
  // run. The rest wait for later runs and don't hold the cursor: they're read again when the scan comes round.
  expiries.sort((a, b) => a.o.deadline - b.o.deadline);
  if (expiries.length > EXPIRIES_PER_RUN) console.log(`${tag} ${expiries.length - EXPIRIES_PER_RUN} past-deadline orders left for later runs`);
  for (const t of expiries.slice(0, EXPIRIES_PER_RUN)) {
    if (overBudget()) break;
    reach(t);
    try {
      const txHash = await send(t.e.account, encodeFunctionData({ abi: accountAbi, functionName: 'expireOrder', args: [t.o.market.id] }), 'expire');
      delete backoff[t.key];
      actions.push({ account: t.e.account, symbol: marketKey(t.o.market), action: 'expired', chunk: t.chunk, txHash });
    } catch (err) {
      failed(t, err);
    }
  }

  // Due fills, the longest-waiting first.
  due.sort((a, b) => b.late - a.late || a.o.deadline - b.o.deadline);
  const quoter = marketQuoter(client, d);
  const snapshot = snapshots(client, d);
  let positions = new Map<string, { collateral: bigint; borrowShares: bigint }>();
  if (due.length) {
    try {
      positions = await readOrderPositions(client, d, due.map((t) => t.e.account), due.map((t) => [t.o]), () => true);
    } catch (err) {
      console.error('[chunks] positions unreadable:', shortError(err));
    }
  }
  /**
   * Whether the factory says `o`'s next fill ends it instead (v11 checkFill: its market's guard now names another pool
   * than the one the order was placed under). The account then refunds the order, so it is ended through NO_ROUTE once
   * rather than quoted on a pool it can't fill on. False before v11, and when the answer can't be had (a fill key that
   * isn't the keeper reverts NotKeeper; fillsOff holds those).
   */
  const poolReplaced = async (e: Entry, o: ChunkOrder): Promise<boolean> => {
    if (e.version < CHECK_FILL_FROM_VERSION || o.guard === undefined) return false;
    const live = await client
      .readContract({ address: current.factory, abi: accountFactoryAbi, functionName: 'checkFill', args: [o.market.id, filler.address, BigInt(o.guard)], account: filler.address })
      .catch(() => true);
    return !live;
  };
  const fills = new Map<string, number>();
  for (const t of due) {
    const { e, o, key } = t;
    if (overBudget()) {
      leftForLater(t);
      continue;
    }
    reach(t);
    const snap = await snapshot(o.market);
    if (!snap) {
      actions.push(waiting(t, 'market unreadable'));
      continue;
    }
    const read = positions.get(key);
    if (!read) {
      actions.push(waiting(t, 'position unreadable'));
      continue;
    }
    try {
      const ends = orderEnds(o, snap.openCheck !== 'unlisted', read) ? 'order ended' : (await poolReplaced(e, o)) ? 'pool replaced' : null;
      if (ends) {
        if (fillsOff) {
          actions.push(waiting(t, fillsOff));
          continue;
        }
        const tx = fillChunkTx(e.account, o.market, 0n, NO_ROUTE);
        const txHash = await send(tx.to, tx.data, 'fill');
        delete backoff[key];
        actions.push({ account: e.account, symbol: marketKey(o.market), action: 'expired', chunk: t.chunk, txHash, reason: ends });
        continue;
      }
      // A market whose oracle or feed can't price it can't be bought on (its orders still end through NO_ROUTE above).
      const reason =
        fillsOff ??
        (!gate.fill ? (gate.reason ?? 'sequencer') : null) ??
        (isPriced(snap) ? holdReason(snap, sessionClosed, feedsStopped, current.version >= 9) : 'no oracle price');
      if (reason || !isPriced(snap)) {
        actions.push(waiting(t, reason ?? 'no oracle price'));
        continue;
      }
      const account = e.account.toLowerCase();
      if ((fills.get(account) ?? 0) >= FILLS_PER_ACCOUNT) {
        actions.push(waiting(t, 'one fill per account a run'));
        continue;
      }
      const position = { ...read, debt: toAssetsUp(read.borrowShares, snap.state.totalBorrowAssets, snap.state.totalBorrowShares) };
      const deadline = block.timestamp + FILL_DEADLINE_S;
      const plan = await planFill(quoter, o, snap, position, deadline);
      if ('wait' in plan) {
        // The order's own terms hold it (its LTV ceiling or oracle tolerance): try it less often each time. A fee rise
        // due before the fill could land holds it for at most FILL_DEADLINE_S: the next run after it tries again.
        if (!plan.hold) strike(backoff, key, now);
        actions.push(waiting(t, plan.wait));
        continue;
      }
      const { minOut, swapIn } = plan;
      // swapIn is exactly what the route swaps (the chunk less skate9's fee at fillFeeBps): the vault router needs it. On
      // a v11 account after a fee cut the account sends a little more, which comes back and goes to the owner.
      const leg = marketLeg(
        d,
        o.market,
        o.market.loan.address,
        e.account,
        { minAmountOut: minOut, minPriceX36: oracleFloorX36(snap.oraclePrice, 'buyCollateral', o.maxOracleDeviationBps), deadline },
        swapIn,
      );
      const tx = fillChunkTx(e.account, o.market, minOut, leg);
      const txHash = await send(tx.to, tx.data, 'fill');
      fills.set(account, (fills.get(account) ?? 0) + 1);
      delete backoff[key];
      actions.push({ account: e.account, symbol: marketKey(o.market), action: 'filled', chunk: t.chunk, txHash });
    } catch (err) {
      failed(t, err);
    }
  }

  if (JSON.stringify(backoff) !== backoffBefore) await store.put(BACKOFF_KEY, backoff, 2 * BACKOFF_S);
  const stopped = Math.min(unfinished ?? Infinity, read.read < count ? read.read : Infinity);
  const stoppedAt = Number.isFinite(stopped) ? (first + stopped) % count : null;
  const next = at(nextEntry(first, stoppedAt, count, !startReached));
  if (count > 0 && next !== saved) await store.put(START_KEY, next);
  if (stoppedAt !== null) console.log(`${tag} budget spent at account ${at(stoppedAt) + 1}/${count}`);
  if (actions.length) {
    console.log(`${tag} ${actions.map((a) => `${a.symbol} ${a.chunk ?? ''} ${a.action}${a.reason ? ` (${a.reason})` : ''}${a.txHash ? ` ${a.txHash}` : ''}`).join(' | ')}`);
  }
  return actions;
}

/** Whether `err` (a send's estimate or call) reverted with the custom error whose selector is `selector`. */
function revertedWith(err: unknown, selector: Hex): boolean {
  const has = (x: unknown) => typeof x === 'string' && x.toLowerCase().startsWith(selector);
  if (err instanceof BaseError && err.walk((e) => has((e as { data?: unknown }).data))) return true;
  return String((err as Error)?.message ?? err).toLowerCase().includes(selector);
}

const waiting = (t: Task, reason: string): ChunkAction => ({ account: t.e.account, symbol: marketKey(t.o.market), action: 'waiting', chunk: t.chunk, reason });

/** How long ahead the operator hears that the factory's holiday calendar runs out (v10's calendarEnd). */
export const CALENDAR_WARN_S = 30 * 86_400;

/**
 * The operator's warning about the holiday calendar: from calendarEnd a v10 factory stops keeper fills on stock
 * markets until SetClosures sends the next dates. Sent daily from CALENDAR_WARN_S before. `end` null: it couldn't be
 * read, so the run can't tell whether the end is near; that is said daily too, under its own key (2026-10-29 final
 * review, F-11).
 */
export function calendarAlert(end: bigint | null, now: number): OpsAlert | null {
  if (end === null) return { key: 'chunks:calendarUnread', text: "Can't read when the holiday calendar runs out. Check calendarEnd.", everyMs: 86_400_000 };
  const left = Number(end) - now;
  if (left > CALENDAR_WARN_S) return null;
  const day = new Date(Number(end) * 1000).toISOString().slice(0, 10);
  const text =
    left <= 0
      ? `Stock fills stopped: the holiday calendar ran out on ${day}. Run SetClosures.`
      : `The holiday calendar runs out on ${day}, and stock fills stop then. Run SetClosures.`;
  return { key: 'chunks:calendar', text, everyMs: 86_400_000 };
}

/**
 * Whether `chain`'s stock feeds have stopped for the weekend at `now` (unix s) while the factory still counts the
 * session open: from KeeperChain.fridayFeedsStopUtcHour on a Friday (UTC) until its Saturday close.
 */
export function weekendFeedsStopped(chain: Pick<KeeperChain, 'fridayFeedsStopUtcHour'>, now: number): boolean {
  if (chain.fridayFeedsStopUtcHour === null) return false;
  const t = new Date(now * 1000);
  return t.getUTCDay() === 5 && t.getUTCHours() >= chain.fridayFeedsStopUtcHour;
}

/** Why a fill waits on each of the open check's answers but "ok" (a stale feed's is 'price frozen'). */
const OPEN_CHECK_HOLDS: Partial<Record<OpenCheck, string>> = {
  paused: 'price paused',
  pool: 'pool under the oracle',
  refused: 'open check refused',
  unknown: 'open check unknown',
  unlisted: 'market delisted',
};

/**
 * Why the market holds every fill right now, or null: its exchange shut (v9), or its chain's stock feeds stopped
 * before that (weekendFeedsStopped); its price frozen or paused; its pool off. `sessions`: the factory's guards say
 * which markets keep exchange hours (v9 on).
 */
function holdReason(snap: MarketSnapshot, sessionClosed: boolean | null, feedsStopped: boolean, sessions: boolean): string | null {
  // A guard that couldn't be read might keep exchange hours: it holds as if it did, closed or not (2026-10-29 final
  // review, F-06). Every listed market has one from v9 on, so null there means the read failed, whether or not the
  // snapshot says guardUnknown.
  if (snap.guardUnknown || (sessions && snap.guard === null)) return 'guard unknown';
  // An unreadable session flag counts as closed: a fill would revert SessionClosed.
  if (snap.guard?.session && sessionClosed !== false) return 'market closed';
  // A fill would price against the feed's last round while the market trades on.
  if (snap.guard?.session && feedsStopped) return 'feeds stopped for the weekend';
  // Every answer of the open check but 'ok' holds the fill; each says which (2026-10-29 final N-4).
  const blocked = snap.openCheck !== null ? snap.openCheck !== 'ok' : snap.priceStale;
  if (blocked) return snap.openCheck ? (OPEN_CHECK_HOLDS[snap.openCheck] ?? 'price frozen') : 'price frozen';
  if (snap.poolDeviationBps > Number(RECOVERED_BPS)) return `pool ${snap.poolDeviationBps} bps off the oracle`;
  return null;
}

/** Each market's snapshot, read once a run; one that fails is read once more, then its orders wait. */
function snapshots(client: PublicClient, d: SkateDeployment): (m: SkateMarket) => Promise<AnyMarketSnapshot | null> {
  const memo = new Map<string, Promise<AnyMarketSnapshot | null>>();
  const retried = new Set<string>();
  return (m) => {
    const id = m.id.toLowerCase();
    let p = memo.get(id);
    if (!p) {
      p = readMarketSnapshot(client, d, m).catch((err) => {
        console.error(`[chunks] ${marketKey(m)} unreadable:`, shortError(err));
        if (!retried.has(id)) {
          retried.add(id);
          memo.delete(id);
        }
        return null;
      });
      memo.set(id, p);
    }
    return p;
  };
}

/** A factory and how many accounts its order set lists. */
interface OrderSet {
  f: AccountsDeployment;
  count: number;
}

/**
 * The accounts of `sets`, end to end, a page at a time from `first` (wrapping) while `readEnd` allows, each with its
 * offset from `first`; `read` is how far it got. It stops at a page that can't be read (`failed`), for the next run.
 * `backward` reads them from the last set's end to the first's start, `first` and the offsets counting from that end.
 * An account read twice (moved within the set between two pages) is kept once.
 */
async function readOrderSets(
  client: PublicClient,
  d: SkateDeployment,
  sets: readonly OrderSet[],
  first: number,
  readEnd: number,
  backward = false,
): Promise<{ entries: Entry[]; read: number; failed: boolean }> {
  const ordered = backward ? [...sets].reverse() : sets;
  const total = sets.reduce((n, s) => n + s.count, 0);
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let read = 0;
  while (read < total && Date.now() <= readEnd) {
    let start = (first + read) % total;
    let i = 0;
    while (start >= ordered[i]!.count) start -= ordered[i++]!.count;
    const { f, count } = ordered[i]!;
    const len = Math.min(PAGE, total - read, count - start);
    const from = backward ? count - start - len : start;
    try {
      const page = await readOrderPage(client, d, f, from, len);
      for (const { index, ...e } of backward ? page.reverse() : page) {
        if (seen.has(e.account.toLowerCase())) continue;
        seen.add(e.account.toLowerCase());
        entries.push({ ...e, offset: read + (backward ? len - 1 - index : index) });
      }
    } catch (err) {
      console.error(`[chunks] v${f.version} accounts from ${from + 1} unreadable:`, shortError(err));
      return { entries, read, failed: true };
    }
    read += len;
  }
  return { entries, read, failed: false };
}

/**
 * Older versions' accounts with orders, for their deadlines only, in the read time the current factory left: every
 * readable older factory's set end to end, from where the last run stopped (cursor in KEEPER KV, written only when it
 * moves), so orders still inside their deadline at the front can't keep the past-deadline ones behind them unread.
 */
async function readOlderOrders(client: PublicClient, d: SkateDeployment, store: KeeperStore, readEnd: number): Promise<Entry[]> {
  const older = [d.previousAccounts, ...d.olderAccounts].filter((a): a is AccountsDeployment => !!a && a.version >= 6);
  if (older.length === 0 || Date.now() > readEnd) return [];
  let counts;
  try {
    counts = await client.multicall({
      contracts: older.map((a) => ({ address: a.factory, abi: accountFactoryAbi, functionName: 'ordersCount' }) as const),
      allowFailure: true,
    });
  } catch (err) {
    console.error('[chunks] older order counts unreadable:', shortError(err));
    return [];
  }
  const sets: OrderSet[] = [];
  older.forEach((f, i) => {
    const r = counts[i]!;
    if (r.status !== 'success') {
      console.error(`[chunks] v${f.version} orders unreadable:`, shortError(r.error));
    } else if (r.result > 0n && f.version < ORDERS_FROM_VERSION) {
      console.error(`[chunks] v${f.version} accounts hold ${r.result} orders the keeper can't read`);
    } else if (r.result > 0n) {
      sets.push({ f, count: Number(r.result) });
    }
  });
  const total = sets.reduce((n, s) => n + s.count, 0);
  if (total === 0) return [];
  const saved = await store.get<number>(OLDER_START_KEY);
  const first = rotateStart(saved, total);
  const { entries, read, failed } = await readOrderSets(client, d, sets, first, readEnd);
  const next = nextEntry(first, read < total ? (first + read) % total : null, total, !(failed && read === 0));
  if (next !== (saved ?? 0)) await store.put(OLDER_START_KEY, next).catch((err) => console.error('[chunks] older cursor not saved:', shortError(err)));
  // Only the current factory's accounts carry an offset: these are only expired, and never hold its cursor.
  return entries.map(({ offset: _offset, ...e }) => e);
}

/**
 * `count` accounts of a factory's order set from `start` (`index` is each one's place in the page): each checked
 * against the factory (an address it doesn't know as its account is never sent anything), with its orders read with
 * the factory version's ABI.
 */
async function readOrderPage(
  client: PublicClient,
  d: SkateDeployment,
  f: AccountsDeployment,
  start: number,
  count: number,
): Promise<(Entry & { index: number })[]> {
  const accounts = await client.readContract({
    address: f.factory,
    abi: accountFactoryAbi,
    functionName: 'accountsWithOrdersPage',
    args: [BigInt(start), BigInt(count)],
  });
  const [known, live] = await Promise.all([
    client.multicall({
      contracts: accounts.map((a) => ({ address: f.factory, abi: accountFactoryAbi, functionName: 'isAccount', args: [a] }) as const),
      allowFailure: true,
    }),
    readLiveOrders(client, d, accounts, f.version),
  ]);
  return accounts.flatMap((account, index) => {
    const k = known[index]!;
    if (k.status !== 'success') return [{ account, version: f.version, orders: null, index }];
    if (k.result !== true) {
      console.error(`[chunks] the v${f.version} factory lists ${account} with an order, but it's not one of its accounts; skipped`);
      return [];
    }
    return [{ account, version: f.version, orders: live[index] ?? null, index }];
  });
}

/**
 * Whether the next fill would end `o` instead of buying: the market was delisted; on v9, the position holds less
 * collateral than the order's last fill left (a trim or a liquidation took some, since an owner can only add while an
 * order is live); before v9, the position is gone.
 */
export function orderEnds(o: Pick<ChunkOrder, 'collateralAfter'>, listed: boolean, position: { collateral: bigint; borrowShares: bigint }): boolean {
  if (!listed) return true;
  if (o.collateralAfter !== undefined) return position.collateral < o.collateralAfter;
  return position.collateral === 0n && position.borrowShares === 0n;
}

/**
 * Orders skipped until a unix time, keyed `account:marketId`, with how many times in a row each has waited on its own
 * terms or failed.
 */
export type Backoff = Record<string, { until: number; strikes: number }>;

export const backoffKey = (account: Address, id: Hex) => `${account.toLowerCase()}:${id.toLowerCase()}`;

export const backingOff = (b: Backoff, key: string, now: number) => (b[key]?.until ?? 0) > now;

/** One more strike against `key`: a failure skips it BACKOFF_S, a wait WAIT_BACKOFF_S doubled per strike before it. */
export function strike(b: Backoff, key: string, now: number, failed = false): void {
  const strikes = (b[key]?.strikes ?? 0) + 1;
  const wait = failed ? BACKOFF_S : Math.min(BACKOFF_S, WAIT_BACKOFF_S * 2 ** (strikes - 1));
  b[key] = { until: now + wait, strikes };
}

/** Drops the entries whose wait ended over BACKOFF_S ago; one that waits again before then keeps its strikes. */
export function pruneBackoff(b: Backoff, now: number): Backoff {
  return Object.fromEntries(Object.entries(b).filter(([, e]) => e.until + BACKOFF_S > now));
}

/**
 * The highest LTV (WAD) a fill may leave the position at: the order's ceiling, never past Morpho's liquidation line or
 * TRIM_LINE_MARGIN under the point where the market's trims start (a fill there would only be trimmed back, at the
 * owner's cost), the line the factory's checkLtv holds every fill to.
 */
export function ltvCeiling(snap: Pick<MarketSnapshot, 'market'> & Partial<Pick<MarketSnapshot, 'trims'>>, o: Pick<ChunkOrder, 'maxLtv'>): bigint {
  let ceiling = snap.market.params.lltv;
  if (o.maxLtv > 0n && o.maxLtv < ceiling) ceiling = o.maxLtv;
  const line = snap.trims ? snap.trims.preLltv - TRIM_LINE_MARGIN : undefined;
  if (line !== undefined && line < ceiling) ceiling = line;
  return ceiling;
}

/**
 * The next chunk's fill, or why it waits. The account takes skate9's fee (`tradeFeeBps`) from what the chunk puts in
 * and swaps the rest, so the quote, the minimum out and the oracle floor are all on that net amount, while the whole
 * borrow joins the debt. An honest quote sits within the pool fee, the recovery gate and the slippage of the oracle:
 * one further under (a bad read, or an RPC that lies) waits, and no fill takes less than that bound.
 *
 * `deadline` (unix s): when the fill's route stops landing. The route settles exactly `swapIn`. On a v11 account that's
 * sized on the order's own fee (fillFeeBps, round 3), which no fill pays more than, so a scheduled rise needs nothing
 * and a lower fee in force leaves a surplus that comes back to the owner. An older account is sized on today's fee and
 * floors the buy on all it sent, so a fill landing after a scheduled rise would ask for more than the account sends
 * (2026-10-29 final review, D-02): it waits for the rise instead (`hold`: the schedule holds it, not the order's own
 * terms; N-3). Without a deadline, today's fee (the order's own on v11).
 */
export async function planFill(
  quoter: Pick<Quoter, 'quote'>,
  o: ChunkOrder,
  snap: Pick<MarketSnapshot, 'oraclePrice' | 'market' | 'tradeFeeBps' | 'swapFeeBps'> &
    Partial<Pick<MarketSnapshot, 'trims' | 'trimsUnknown' | 'swapFeePips' | 'nextFeeBps' | 'nextFeeFrom'>>,
  position: { collateral: bigint; debt: bigint },
  deadline?: bigint,
): Promise<{ minOut: bigint; swapIn: bigint } | { wait: string; hold?: true }> {
  // Without the trim line a fill could land past it.
  if (snap.trimsUnknown) return { wait: 'trims unknown' };
  if (deadline !== undefined && fillHeldForFeeRise(o, snap, deadline)) return { wait: 'fee rise due', hold: true };
  const { borrow } = nextChunk(o);
  const swapIn = deadline === undefined ? nextChunkSwapIn(o, snap.tradeFeeBps) : nextChunkSwapIn(o, snap, deadline);
  if (!canBack(position, snap, o, borrow, swapIn)) return { wait: 'over the LTV ceiling' };
  const quoted = await quoter.quote(o.market.pool, o.market.loan.address, swapIn);
  const fair = oracleAmountOut(swapIn, snap.oraclePrice, 'buyCollateral');
  const floor = (fair * BigInt(10_000 - o.maxOracleDeviationBps)) / 10_000n;
  if (quoted < floor) return { wait: 'quote under the order limit' };
  const sane = (fair * (10_000n - poolFeeBps(snap) - RECOVERED_BPS - SLIPPAGE_BPS)) / 10_000n;
  if (quoted < sane) return { wait: 'quote far under the oracle' };
  const planned = (quoted * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  // The ceiling at the expected fill: past it the account would refuse (the price fell since the order was placed), so
  // wait for it to recover or the order to expire.
  const value = ((position.collateral + quoted) * snap.oraclePrice) / ORACLE_PRICE_SCALE;
  if ((position.debt + borrow) * WAD > value * ltvCeiling(snap, o)) return { wait: 'over the LTV ceiling' };
  const minOut = [planned, sane, floor].reduce((a, b) => (b > a ? b : a));
  return { minOut, swapIn };
}

/**
 * Whether the position could back the next chunk at the oracle price, under ltvCeiling: the whole `borrow` joins the
 * debt, and `swapIn` (after the fee) buys the collateral. Optimistic (a real fill gets less than the oracle amount), so
 * it only rules out orders that can't fill: those wait without a quote.
 */
export function canBack(
  position: { collateral: bigint; debt: bigint },
  snap: Pick<MarketSnapshot, 'oraclePrice' | 'market'> & Partial<Pick<MarketSnapshot, 'trims'>>,
  o: Pick<ChunkOrder, 'maxLtv'>,
  borrow: bigint,
  swapIn: bigint,
): boolean {
  const value = ((position.collateral + oracleAmountOut(swapIn, snap.oraclePrice, 'buyCollateral')) * snap.oraclePrice) / ORACLE_PRICE_SCALE;
  return (position.debt + borrow) * WAD <= value * ltvCeiling(snap, o);
}

/** The Morpho position behind every order `wanted` picks, in one multicall, keyed like the backoff; missing where the read failed. */
export async function readOrderPositions(
  client: Pick<PublicClient, 'multicall'>,
  d: Pick<SkateDeployment, 'morpho'>,
  accounts: readonly Address[],
  live: readonly (readonly ChunkOrder[] | null)[],
  wanted: (account: Address, o: ChunkOrder) => boolean,
): Promise<Map<string, { collateral: bigint; borrowShares: bigint }>> {
  const pairs = accounts.flatMap((account, i) => (live[i] ?? []).filter((o) => wanted(account, o)).map((o) => ({ account, id: o.market.id })));
  const out = new Map<string, { collateral: bigint; borrowShares: bigint }>();
  if (pairs.length === 0) return out;
  const results = await client.multicall({
    contracts: pairs.map((p) => ({ address: d.morpho, abi: morphoAbi, functionName: 'position', args: [p.id, p.account] }) as const),
    allowFailure: true,
    batchSize: MULTICALL_BYTES,
  });
  results.forEach((r, i) => {
    if (r.status !== 'success') return;
    const [, borrowShares, collateral] = r.result;
    out.set(backoffKey(pairs[i]!.account, pairs[i]!.id), { collateral, borrowShares });
  });
  return out;
}

/**
 * Every account's live orders in one multicall, read with its version's ABI (only that version's decodes its answer:
 * v9's can't read a v8 account's); null where the read failed.
 */
export async function readLiveOrders(
  client: Pick<PublicClient, 'multicall'>,
  d: Pick<SkateDeployment, 'markets'>,
  accounts: readonly Address[],
  version: AccountVersion,
): Promise<(ChunkOrder[] | null)[]> {
  if (accounts.length === 0) return [];
  const abi = liveOrdersAbiFor(version);
  const results = await client.multicall({
    contracts: accounts.map((a) => ({ address: a, abi, functionName: 'liveOrders' }) as const),
    allowFailure: true,
  });
  return results.map((r) => (r.status === 'success' ? chunkOrdersFrom(version, r.result, d) : null));
}
