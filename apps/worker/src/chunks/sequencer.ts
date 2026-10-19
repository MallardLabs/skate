// Sequencer pause for chunk fills. There is no uptime feed for this chain, so the keeper watches the chain's own
// clock: when the latest block lags wall-clock time by more than SEQUENCER_LAG_S the sequencer is taken as down, and
// fills stay off until it has been back for SEQUENCER_GRACE_MS, so prices and pools can catch up first.
// Runbook for a long outage: delist the affected markets so opens stop on-chain too.
import type { KeeperStore } from '../state';

export const SEQUENCER_LAG_S = 300;
export const SEQUENCER_GRACE_MS = 3_600_000;
export const DOWN_KEY = 'sequencer:down';
export const RESUMED_KEY = 'sequencer:resumedAt';

export interface SequencerGate {
  /** Whether chunk fills may run. */
  fill: boolean;
  /** The chain looks halted right now: nothing sent would land, so skip the whole run. */
  down: boolean;
  reason?: string;
}

/** Checks the latest block's time against `nowMs`, and records when the sequencer stops and comes back. */
export async function sequencerGate(store: KeeperStore, blockTimestamp: number, nowMs: number): Promise<SequencerGate> {
  const lag = nowMs / 1000 - blockTimestamp;
  if (lag > SEQUENCER_LAG_S) {
    if ((await store.get<number>(DOWN_KEY)) === null) await store.put(DOWN_KEY, nowMs, 30 * 86_400);
    return { fill: false, down: true, reason: `sequencer ${Math.round(lag / 60)} min behind` };
  }
  if ((await store.get<number>(DOWN_KEY)) !== null) {
    await store.put(RESUMED_KEY, nowMs, (2 * SEQUENCER_GRACE_MS) / 1000);
    await store.delete(DOWN_KEY);
    return { fill: false, down: false, reason: 'sequencer just resumed' };
  }
  const resumedAt = await store.get<number>(RESUMED_KEY);
  if (resumedAt !== null && nowMs - resumedAt < SEQUENCER_GRACE_MS) {
    return { fill: false, down: false, reason: `sequencer resumed ${Math.round((nowMs - resumedAt) / 60_000)} min ago` };
  }
  return { fill: true, down: false };
}
