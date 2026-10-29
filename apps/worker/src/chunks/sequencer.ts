// Sequencer pause for chunk fills, per chain. Robinhood Chain has no uptime feed, so the keeper watches each chain's own
// clock, from every RPC it is configured with, and takes the newest head: one RPC that lags (or lies) can't stop fills.
// When every one's head lags wall-clock time by more than SEQUENCER_LAG_S the sequencer is taken as down (a lone RPC's
// lag needs a second run to agree), and fills stay off until it has been back for SEQUENCER_GRACE_MS, so prices and
// pools can catch up first. An outage no run saw (every RPC failing, or the worker not running) shows in the blocks the
// chain didn't make meanwhile, at the rate it makes them while watched: the grace starts then too. Expiries run
// throughout. The state is one KEEPER KV key per chain (keeper/chains.ts chainStore). A head no honest RPC of this chain
// could give is left out before the newest is taken: one from another chain (a misconfigured URL), or one timed ahead
// of the clock by more than SEQUENCER_SKEW_S, which would otherwise hide an outage, or start the grace from blocks that
// never came. An RPC that lies within those bounds is the operator's choice of provider.
// Runbook for a long outage: delist the affected markets so opens stop on-chain too.
import { createPublicClient } from 'viem';
import type { Env } from '../env';
import { keeperTransport } from '../keeper/chain';
import { ROBINHOOD_TESTNET, type KeeperChain } from '../keeper/chains';
import type { KeeperStore } from '../state';

export const SEQUENCER_LAG_S = 300;
export const SEQUENCER_GRACE_MS = 3_600_000;
/** How far ahead of the worker's clock a head may be timed: clock drift, never a real lead. */
export const SEQUENCER_SKEW_S = 60;
export const SEQUENCER_KEY = 'sequencer:v2';

export interface SequencerGate {
  /** Whether chunk fills may run. */
  fill: boolean;
  /** The chain looks halted right now: fills are off (expiries still run). */
  down: boolean;
  reason?: string;
}

/** A chain head: its block number and time (unix seconds). */
export interface Head {
  number: bigint;
  timestamp: number;
}

export interface SequencerState {
  /** When every head first lagged (unix ms), while it still does. */
  downSince?: number;
  /** When fills' hour of grace began: the chain came back, or an outage no run saw ended (unix ms). */
  resumedAt?: number;
  /** A lone RPC's head lagged last run, unconfirmed (unix ms). */
  lagging?: number;
  /** The last head seen keeping up, and when (unix ms). */
  seen?: { at: number; block: string; ts: number };
  /** Blocks a second while watched (a moving average), for spotting blocks that never came. */
  rate?: number;
}

/**
 * Every RPC configured for `chain` (its signing RPC too), each on its own: its latest block, with its chain id in the
 * same request; those that fail, or answer for another chain, are left out.
 */
export async function readHeads(env: Env, chain: KeeperChain = ROBINHOOD_TESTNET): Promise<Head[]> {
  const urls = [...new Set([chain.signingUrl(env), ...chain.readUrls(env)])];
  const reads = await Promise.allSettled(
    urls.map((url) => {
      const client = createPublicClient({ chain: chain.chain, transport: keeperTransport([url], true) });
      return Promise.all([client.getChainId(), client.getBlock({ blockTag: 'latest' })]);
    }),
  );
  return reads.flatMap((r) => {
    if (r.status !== 'fulfilled') return [];
    const [id, block] = r.value;
    if (id !== chain.chain.id) {
      console.error(`[chunks] an RPC configured for chain ${chain.chain.id} answers as chain ${id}; its head is left out`);
      return [];
    }
    return block.number !== null ? [{ number: block.number, timestamp: Number(block.timestamp) }] : [];
  });
}

const minutes = (ms: number) => Math.round(ms / 60_000);

/** What the gate says on `state` without a new head: for the status page. */
export function gateFromState(state: SequencerState, nowMs: number): SequencerGate {
  if (state.downSince !== undefined) return { fill: false, down: true, reason: `sequencer down for ${minutes(nowMs - state.downSince)} min` };
  if (state.resumedAt !== undefined && nowMs - state.resumedAt < SEQUENCER_GRACE_MS) {
    return { fill: false, down: false, reason: `sequencer resumed ${minutes(nowMs - state.resumedAt)} min ago` };
  }
  return { fill: true, down: false };
}

/**
 * Checks the newest of the heads `read` against `nowMs`, and records when the sequencer stops and comes back. A head
 * timed past the clock (SEQUENCER_SKEW_S) is no head of this chain: it isn't the newest, and isn't a second RPC either.
 */
export async function sequencerGate(store: KeeperStore, read: readonly Head[], nowMs: number): Promise<SequencerGate> {
  if (read.length === 0) return { fill: false, down: false, reason: 'chain unreadable' };
  const heads = read.filter((h) => h.timestamp <= nowMs / 1000 + SEQUENCER_SKEW_S);
  if (heads.length === 0) return { fill: false, down: false, reason: 'chain time ahead of the clock' };
  const state = (await store.get<SequencerState>(SEQUENCER_KEY)) ?? {};
  const before = JSON.stringify(state);
  const newest = heads.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));
  const lag = nowMs / 1000 - newest.timestamp;
  let gate: SequencerGate;
  if (lag > SEQUENCER_LAG_S) {
    // A lone RPC behind may be that RPC: down once a second run, or a second RPC, agrees.
    const confirmed = heads.length > 1 || state.lagging !== undefined || state.downSince !== undefined;
    if (confirmed) {
      state.downSince ??= state.lagging ?? nowMs;
      delete state.lagging;
      gate = { fill: false, down: true, reason: `sequencer ${minutes(lag * 1000)} min behind` };
    } else {
      state.lagging = nowMs;
      gate = { fill: false, down: false, reason: `the one RPC that answered is ${minutes(lag * 1000)} min behind` };
    }
  } else {
    delete state.lagging;
    const gap = unseenGap(state, newest);
    if (state.downSince !== undefined) {
      delete state.downSince;
      state.resumedAt = nowMs;
      gate = { fill: false, down: false, reason: 'sequencer just resumed' };
    } else if (gap !== null && gap > SEQUENCER_LAG_S) {
      state.resumedAt = nowMs;
      gate = { fill: false, down: false, reason: `no blocks for about ${minutes(gap * 1000)} min while the keeper wasn't watching` };
    } else {
      gate = gateFromState(state, nowMs);
    }
    noteRate(state, newest);
    state.seen = { at: nowMs, block: newest.number.toString(), ts: newest.timestamp };
  }
  if (JSON.stringify(state) !== before) await store.put(SEQUENCER_KEY, state, 30 * 86_400);
  return gate;
}

/**
 * Seconds of chain time since the last head seen that the chain made no blocks for, at its watched rate: null while it
 * was watched (the last head is under SEQUENCER_LAG_S old). With no rate yet, all of that time counts.
 */
function unseenGap(state: SequencerState, head: Head): number | null {
  if (!state.seen) return null;
  const elapsed = head.timestamp - state.seen.ts;
  if (elapsed <= SEQUENCER_LAG_S) return null;
  const blocks = Number(head.number - BigInt(state.seen.block));
  return state.rate ? elapsed - blocks / state.rate : elapsed;
}

/** Folds the blocks a second since the last head seen into the average, over spans the keeper watched (a run or so). */
function noteRate(state: SequencerState, head: Head): void {
  if (!state.seen) return;
  const elapsed = head.timestamp - state.seen.ts;
  if (elapsed < 30 || elapsed > SEQUENCER_LAG_S) return;
  const rate = Number(head.number - BigInt(state.seen.block)) / elapsed;
  state.rate = state.rate === undefined ? rate : state.rate * 0.8 + rate * 0.2;
}
