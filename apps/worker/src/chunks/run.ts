import {
  deployments,
  fillChunkTx,
  nextChunk,
  nextChunkSwapIn,
  oracleAmountOut,
  oracleFloorX36,
  readMarketSnapshot,
  marketLeg,
  marketQuoter,
  accountAbi,
  accountFactoryAbi,
  morphoAbi,
  toAssetsUp,
  type ChunkOrder,
  type MarketSnapshot,
  type Quoter,
  type SkateDeployment,
} from '@skate/sdk';
import { createWalletClient, encodeFunctionData, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';
import { keeperStore, nextEntry, rotateStart } from '../state';
import { sequencerGate } from './sequencer';

/**
 * Chunk filler: every minute, after the price keeper has pulled the pools back to the oracle, fill the next chunk of
 * every live order whose wait is over, whose market's price passes the factory's guard, whose pool has recovered and
 * whose fill stays under the order's LTV ceiling. Each fill is bounded on-chain by the order's own oracle tolerance
 * and ceiling (SkateAccount.fillChunk); this side only picks when and how. Orders past their deadline are ended, and
 * so are orders on a delisted market or a position that's gone (the fill ends them), which returns the unused deposit
 * to the owner. A run stops sending after RUN_BUDGET_MS so the next minute's trims aren't held up.
 *
 * The factory's order set is read whole before anything is sent (an order that ends moves the set's last account
 * into its slot, which a page read later would skip), then scanned PAGE accounts at a time, each page's orders and
 * their positions in one multicall each, and the budget is checked before every account and order. The scan starts
 * at the account the last run's budget ran out on (cursor in KEEPER KV when bound), so accounts that eat the budget
 * can't keep the ones after them from ever being filled. Fills pause while the sequencer is down and for an hour
 * after it resumes (./sequencer.ts); expiries still run.
 *
 * Orders are cheap to place (a first chunk can be a few wei of collateral), so an order costs the run as little as
 * possible until it looks fillable: each market's snapshot is read once a run, an order the position can't back at
 * the market's LLTV waits without a quote, an order that waits on its own terms (its LTV ceiling or oracle tolerance)
 * is skipped for WAIT_BACKOFF_S, doubling each time in a row up to BACKOFF_S, and an order whose fill failed is
 * skipped for BACKOFF_S.
 */

const CHAIN_ID = robinhoodTestnet.id;
/** Fill only once the pool is back within this many bps of the oracle. */
const RECOVERED_BPS = 15;
/** Slippage allowed against the keeper's own quote. */
const SLIPPAGE_BPS = 30n;
const RECEIPT_TIMEOUT_MS = 20_000;
/** Stop sending fills this long into a run; the rest wait for the next minute. */
const RUN_BUDGET_MS = 30_000;
/** Accounts per page of the factory's order set. */
const PAGE = 200;
/** Multicall calldata per eth_call: a few hundred position reads to a subrequest. */
const MULTICALL_BYTES = 32_768;
/** An index into the order set, not a page. */
const START_KEY = 'chunks:start:v2';
/** After a failed fill or expiry, skip that order this long; also the longest a waiting order is skipped. */
export const BACKOFF_S = 15 * 60;
/** An order that waits on its own terms is skipped this long, doubling each time in a row. */
export const WAIT_BACKOFF_S = 2 * 60;
const BACKOFF_KEY = 'chunks:backoff:v2';
const WAD = 10n ** 18n;
const ORACLE_PRICE_SCALE = 10n ** 36n;

export interface ChunkAction {
  account: Address;
  symbol: string;
  action: 'filled' | 'expired' | 'waiting' | 'failed';
  chunk?: string;
  reason?: string;
  txHash?: Hex;
}

export async function runChunks(env: Env): Promise<ChunkAction[]> {
  const d: SkateDeployment | undefined = deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = privateKeyToAccount(pk);
  const client = testnetClient(env);
  const wallet = createWalletClient({ account: keeper, chain: robinhoodTestnet, transport: testnetTransport(env) });

  const factory = d.accounts.factory;
  const store = keeperStore(env);
  // The sequencer check runs even with no orders, so an outage and its end are always recorded.
  const block = await client.getBlock();
  const now = Number(block.timestamp);
  const gate = await sequencerGate(store, now, Date.now());
  if (gate.down) {
    console.log(`[chunks] skipped (${gate.reason})`);
    return [];
  }
  const count = Number(await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'ordersCount' }));
  if (count === 0) return [];
  const quoter = marketQuoter(client, d);
  const actions: ChunkAction[] = [];
  const started = Date.now();
  const overBudget = () => Date.now() - started > RUN_BUDGET_MS;

  const send = async (to: Address, data: Hex): Promise<Hex> => {
    const gas = ((await client.estimateGas({ account: keeper.address, to, data })) * 13n) / 10n;
    const hash = await wallet.sendTransaction({ to, data, gas });
    const r = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
    if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
    return hash;
  };

  const snaps = new Map<Hex, Promise<MarketSnapshot>>();
  const snapshot = (market: ChunkOrder['market']) => {
    let s = snaps.get(market.id);
    if (!s) snaps.set(market.id, (s = readMarketSnapshot(client as PublicClient, d, market)));
    return s;
  };
  const backoff = pruneBackoff((await store.get<Backoff>(BACKOFF_KEY)) ?? {}, now);
  const backoffBefore = JSON.stringify(backoff);

  const all = await readOrderAccounts(client as PublicClient, factory, count);
  if (all.length === 0) return [];
  const saved = await store.get<number>(START_KEY);
  const first = rotateStart(saved, all.length);
  let stoppedAt: number | null = null;
  scan: for (let done = 0; done < all.length; done += PAGE) {
    // This page's indexes into the order set, from the cursor, wrapping around.
    const at = Array.from({ length: Math.min(PAGE, all.length - done) }, (_, j) => (first + done + j) % all.length);
    if (overBudget()) {
      stoppedAt = at[0]!;
      break;
    }
    const accounts = at.map((i) => all[i]!);
    let live: Awaited<ReturnType<typeof readLiveOrders>>;
    let positions: Awaited<ReturnType<typeof readOrderPositions>>;
    try {
      live = await readLiveOrders(client as PublicClient, d, accounts);
      const due = (account: Address, o: ChunkOrder) =>
        !backingOff(backoff, backoffKey(account, o.market.id), now) && now <= o.deadline && now >= o.lastFill + o.minInterval;
      const markets = new Map(live.flatMap((orders, j) => (orders ?? []).filter((o) => due(accounts[j]!, o)).map((o) => [o.market.id, o.market])));
      // The due markets' snapshots alongside; one that fails fails its orders below.
      [positions] = await Promise.all([
        readOrderPositions(client as PublicClient, d, accounts, live, due),
        ...[...markets.values()].map((m) => snapshot(m).catch(() => null)),
      ]);
    } catch (err) {
      console.error(`[chunks] accounts from ${at[0]! + 1} unreadable:`, shortError(err));
      continue;
    }
    for (const [j, account] of accounts.entries()) {
      if (overBudget()) {
        stoppedAt = at[j]!;
        break scan;
      }
      const orders = live[j];
      if (!orders) {
        actions.push({ account, symbol: '?', action: 'failed', reason: 'orders unreadable' });
        continue;
      }
      for (const o of orders) {
        const symbol = o.market.symbol;
        const chunk = `${o.chunksTotal - o.chunksLeft + 1}/${o.chunksTotal}`;
        const key = backoffKey(account, o.market.id);
        if (backingOff(backoff, key, now)) {
          actions.push({ account, symbol, action: 'waiting', chunk, reason: 'backing off' });
          continue;
        }
        // The rest of this account's orders go first next run.
        if (overBudget()) {
          stoppedAt = at[j]!;
          break scan;
        }
        try {
          if (now > o.deadline) {
            const txHash = await send(account, encodeFunctionData({ abi: accountAbi, functionName: 'expireOrder', args: [o.market.id] }));
            delete backoff[key];
            actions.push({ account, symbol, action: 'expired', chunk, txHash });
            continue;
          }
          if (now < o.lastFill + o.minInterval) {
            actions.push({ account, symbol, action: 'waiting', chunk, reason: 'interval' });
            continue;
          }
          const snap = await snapshot(o.market);
          const read = positions.get(key);
          if (!read) throw new Error('position unreadable');
          const position = { ...read, debt: toAssetsUp(read.borrowShares, snap.state.totalBorrowAssets, snap.state.totalBorrowShares) };
          // A delisted market or a position that's gone: the fill ends the order and refunds the deposit.
          if (snap.openCheck === 'unlisted' || (position.collateral === 0n && position.borrowShares === 0n)) {
            // Nothing is bought: the leg is a placeholder the account never calls.
            const tx = fillChunkTx(account, o.market, 0n, marketLeg(d, o.market, o.market.loan.address, account, { minAmountOut: 1n, minPriceX36: 1n, deadline: block.timestamp + 300n }, 1n));
            const txHash = await send(tx.to, tx.data);
            delete backoff[key];
            actions.push({ account, symbol, action: 'expired', chunk, txHash, reason: 'order ended' });
            continue;
          }
          if (!gate.fill) {
            actions.push({ account, symbol, action: 'waiting', chunk, reason: gate.reason });
            continue;
          }
          const blocked = snap.openCheck !== null ? snap.openCheck !== 'ok' : snap.priceStale;
          if (blocked) {
            actions.push({ account, symbol, action: 'waiting', chunk, reason: snap.openCheck === 'paused' ? 'price paused' : 'price frozen' });
            continue;
          }
          if (snap.poolDeviationBps > RECOVERED_BPS) {
            actions.push({ account, symbol, action: 'waiting', chunk, reason: `pool ${snap.poolDeviationBps} bps off the oracle` });
            continue;
          }
          const plan = await planFill(quoter, o, snap, position);
          if ('wait' in plan) {
            // The order's own terms hold it (its LTV ceiling or oracle tolerance): try it less often each time.
            strike(backoff, key, now);
            actions.push({ account, symbol, action: 'waiting', chunk, reason: plan.wait });
            continue;
          }
          const { minOut, swapIn } = plan;
          // swapIn is exactly what the account sends the route (the chunk less skate9's fee): the vault router needs it.
          const leg = marketLeg(
            d,
            o.market,
            o.market.loan.address,
            account,
            {
              minAmountOut: minOut,
              minPriceX36: oracleFloorX36(snap.oraclePrice, 'buyCollateral', o.maxOracleDeviationBps),
              deadline: block.timestamp + 300n,
            },
            swapIn,
          );
          const tx = fillChunkTx(account, o.market, minOut, leg);
          const txHash = await send(tx.to, tx.data);
          delete backoff[key];
          actions.push({ account, symbol, action: 'filled', chunk, txHash });
        } catch (err) {
          strike(backoff, key, now, true);
          actions.push({ account, symbol, action: 'failed', chunk, reason: shortError(err) });
        }
      }
    }
  }
  if (JSON.stringify(backoff) !== backoffBefore) await store.put(BACKOFF_KEY, backoff, 2 * BACKOFF_S);
  const next = nextEntry(first, stoppedAt, all.length);
  if (next !== (saved ?? 0)) await store.put(START_KEY, next);
  if (stoppedAt !== null) console.log(`[chunks] budget spent at account ${stoppedAt + 1}/${all.length}`);
  console.log(
    `[chunks] ${actions.map((a) => `${a.symbol} ${a.chunk ?? ''} ${a.action}${a.reason ? ` (${a.reason})` : ''}${a.txHash ? ` ${a.txHash}` : ''}`).join(' | ')}`,
  );
  return actions;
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
 * The next chunk's fill, or why it waits. The account takes skate9's fee (`tradeFeeBps`) from what the chunk puts in
 * and swaps the rest, so the quote, the minimum out and the oracle floor are all on that net amount, while the whole
 * borrow joins the debt.
 */
export async function planFill(
  quoter: Pick<Quoter, 'quote'>,
  o: ChunkOrder,
  snap: Pick<MarketSnapshot, 'oraclePrice' | 'market' | 'tradeFeeBps'>,
  position: { collateral: bigint; debt: bigint },
): Promise<{ minOut: bigint; swapIn: bigint } | { wait: string }> {
  const { borrow } = nextChunk(o);
  const swapIn = nextChunkSwapIn(o, snap.tradeFeeBps);
  if (!canBack(position, snap, o, borrow, swapIn)) return { wait: 'over the LTV ceiling' };
  const quoted = await quoter.quote(o.market.pool, o.market.loan.address, swapIn);
  const fair = oracleAmountOut(swapIn, snap.oraclePrice, 'buyCollateral');
  const floor = (fair * BigInt(10_000 - o.maxOracleDeviationBps)) / 10_000n;
  if (quoted < floor) return { wait: 'quote under the order limit' };
  const planned = (quoted * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  // The order's LTV ceiling, at the expected fill: past it the account would refuse (the price fell since the order
  // was placed), so wait for it to recover or the order to expire.
  if (o.maxLtv > 0n) {
    const value = ((position.collateral + quoted) * snap.oraclePrice) / ORACLE_PRICE_SCALE;
    if ((position.debt + borrow) * WAD > value * o.maxLtv) return { wait: 'over the LTV ceiling' };
  }
  return { minOut: planned > floor ? planned : floor, swapIn };
}

/**
 * Whether the position could back the next chunk at the oracle price, under the order's LTV ceiling or, without one,
 * the market's LLTV: the whole `borrow` joins the debt, and `swapIn` (after the fee) buys the collateral. Optimistic
 * (a real fill gets less than the oracle amount), so it only rules out orders that can't fill: those wait without a
 * quote.
 */
export function canBack(
  position: { collateral: bigint; debt: bigint },
  snap: Pick<MarketSnapshot, 'oraclePrice' | 'market'>,
  o: Pick<ChunkOrder, 'maxLtv'>,
  borrow: bigint,
  swapIn: bigint,
): boolean {
  const lltv = snap.market.params.lltv;
  const ceiling = o.maxLtv > 0n && o.maxLtv < lltv ? o.maxLtv : lltv;
  const value = ((position.collateral + oracleAmountOut(swapIn, snap.oraclePrice, 'buyCollateral')) * snap.oraclePrice) / ORACLE_PRICE_SCALE;
  return (position.debt + borrow) * WAD <= value * ceiling;
}

/** Raw `liveOrders()` output as ChunkOrders, for markets this deployment lists (others are never filled). */
export function toChunkOrders(
  d: Pick<SkateDeployment, 'markets'>,
  ids: readonly Hex[],
  orders: readonly {
    loanLeft: bigint;
    borrowLeft: bigint;
    chunksLeft: number | bigint;
    chunksTotal: number | bigint;
    maxOracleDeviationBps: number | bigint;
    minInterval: number | bigint;
    lastFill: number | bigint;
    deadline: number | bigint;
    maxLtv: bigint;
    feeBps: number | bigint;
  }[],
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
      feeBps: Number(o.feeBps),
    });
  });
  return out;
}

/** Every account with a live order, a page per read, all at once; a page that can't be read sits this run out. */
async function readOrderAccounts(client: PublicClient, factory: Address, count: number): Promise<Address[]> {
  const pages = await Promise.allSettled(
    Array.from({ length: Math.ceil(count / PAGE) }, (_, p) =>
      client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'accountsWithOrdersPage', args: [BigInt(p * PAGE), BigInt(PAGE)] }),
    ),
  );
  return pages.flatMap((r, p) => {
    if (r.status === 'fulfilled') return [...r.value];
    console.error(`[chunks] page ${p} unreadable:`, shortError(r.reason));
    return [];
  });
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

/** Every account's live orders in one multicall; null where the read failed. */
async function readLiveOrders(client: PublicClient, d: SkateDeployment, accounts: readonly Address[]): Promise<(ChunkOrder[] | null)[]> {
  if (accounts.length === 0) return [];
  const results = await client.multicall({
    contracts: accounts.map((a) => ({ address: a, abi: accountAbi, functionName: 'liveOrders' }) as const),
    allowFailure: true,
  });
  return results.map((r) => (r.status === 'success' ? toChunkOrders(d, r.result[0], r.result[1]) : null));
}
