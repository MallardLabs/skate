// The minute's keeper chain. Every step shares the keeper's key, so they run one after another, each in its own catch:
// nothing one does can stop or fail the next. A KV lease keeps two minutes' chains from running at once (their sends
// would race for nonces), and a deadline keeps a chain from running into the next minute: no step starts after it, and
// each step's own budgets and receipt waits end by it. A read already in flight isn't cut, so an RPC that hangs instead
// of failing can carry a chain past its minute (A:H624); the lease then skips the next minute rather than overlap it.
// On an alerts minute the fills and rates end early enough to leave the alerts their budget, and alerts a minute missed
// (skipped for the lease, or out of time) run the minute after.
import { ALERTS_EVERY_MIN, ALERTS_RUN_BUDGET_MS, alertsDue } from '../alerts/config';
import { runAlerts } from '../alerts/run';
import { runChunks } from '../chunks/run';
import type { Env } from '../env';
import { logError } from '../http';
import { runRates } from '../rates/run';
import { keeperStore, type KeeperStore } from '../state';
import { runTrims } from '../trims/run';
import { runVaultRates } from '../vaults/run';
import { shortError } from './chain';
import { runKeeper } from './run';

const LEASE_KEY = 'keeper:lease:v1';
/** A lease lasts this long unless released: a chain that dies holds up at most the next minute's. */
export const LEASE_TTL_S = 90;
/** No step starts this long after the chain began, and each step's budgets end by then. */
export const CHAIN_DEADLINE_MS = 50_000;
/** What an alerts run needs before the deadline: its send budget, and a few seconds for its reads before it. */
export const ALERTS_RESERVE_MS = ALERTS_RUN_BUDGET_MS + 5_000;
/** The cron minute (scheduledTime, unix ms) of the last chain that started the alerts. */
const ALERTS_AT_KEY = 'keeper:alertsAt:v1';

export interface Lease {
  release(): Promise<void>;
}

/**
 * The run lease (`key`: the keeper chain's, or another chain of runs' own), or null when another run holds it. KV is
 * eventually consistent across locations, so this is best effort: it reads the lease back after writing it, and gives
 * up when another run's write won.
 */
export async function takeLease(store: KeeperStore, id: string, nowMs = Date.now(), key = LEASE_KEY): Promise<Lease | null> {
  const held = await store.get<{ id: string; until: number }>(key);
  if (held && held.id !== id && held.until > nowMs) return null;
  await store.put(key, { id, until: nowMs + LEASE_TTL_S * 1000 }, LEASE_TTL_S);
  if ((await store.get<{ id: string }>(key))?.id !== id) return null;
  return {
    release: async () => {
      if ((await store.get<{ id: string }>(key))?.id === id) await store.delete(key);
    },
  };
}

/**
 * Whether the chain for the cron minute `scheduledTime` ends with the alerts: every ALERTS_EVERY_MIN minutes, and any
 * minute once their last run is more than that ago (a chain skipped them), so a busy minute delays them one, not five.
 */
export async function alertsDueAt(store: KeeperStore, scheduledTime: number): Promise<boolean> {
  if (alertsDue(scheduledTime)) return true;
  const last = await store.get<number>(ALERTS_AT_KEY).catch(() => null);
  return typeof last === 'number' && scheduledTime - last > ALERTS_EVERY_MIN * 60_000;
}

/** The minute's chain: price feeds, vault rates, trims, chunk fills, rates, and every few minutes the alerts. */
export async function runChain(env: Env, scheduledTime: number): Promise<void> {
  const store = keeperStore(env);
  let lease: Lease | null = null;
  try {
    lease = await takeLease(store, crypto.randomUUID());
    if (!lease) {
      console.warn('[keeper] skipped: the last run still holds the lease');
      return;
    }
  } catch (err) {
    // KV unreachable: run anyway, as before there was a lease.
    console.error('[keeper] lease unreadable, running without it:', shortError(err));
  }
  const deadline = Date.now() + CHAIN_DEADLINE_MS;
  try {
    const alerts = await alertsDueAt(store, scheduledTime);
    // Fills and rates can wait a minute; the alerts are what users hear in a sharp drop, when the trims are busiest.
    const later = alerts ? deadline - ALERTS_RESERVE_MS : deadline;
    await step('keeper', () => runKeeper(env, { deadline }), deadline);
    // Testnet vault markets follow their mainnet vault's savings rate.
    await step('vaults', () => runVaultRates(env, { deadline }), deadline);
    // Gentle trims for positions sliding toward liquidation, before anything that could hold them up.
    await step('trims', () => runTrims(env, { deadline }), deadline);
    // Chunk orders fill once the pools are pulled back to the oracle.
    await step('chunks', () => runChunks(env, { deadline: later }), later);
    await step('rates', () => runRates(env, { deadline: later }), later);
    // Last, so they never share the RPC with the keeper's sends.
    if (alerts) {
      await step(
        'alerts',
        async () => {
          await store.put(ALERTS_AT_KEY, scheduledTime, 86_400).catch((err) => console.error('[alerts] run time not saved:', shortError(err)));
          return runAlerts(env, scheduledTime);
        },
        deadline,
      );
    }
  } finally {
    await lease?.release().catch((err) => console.error('[keeper] lease not released:', shortError(err)));
  }
}

/** Runs one step: never past the deadline, logging a crash instead of throwing, and flagging one that ran past a minute. */
export async function step(name: string, run: () => Promise<unknown>, deadline: number): Promise<void> {
  if (Date.now() > deadline) {
    console.warn(`[${name}] skipped: the minute is out of time`);
    return;
  }
  const started = Date.now();
  try {
    await run();
  } catch (err) {
    console.error(`[${name}] run crashed:`, logError(err));
  }
  const ms = Date.now() - started;
  if (ms > 60_000) console.warn(`[${name}] took ${Math.round(ms / 1000)} s`);
}
