import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALERTS_RUN_BUDGET_MS } from '../src/alerts/config';
import type { Env } from '../src/env';
import { CHAIN_DEADLINE_MS, runChain } from '../src/keeper/schedule';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// Every step stands in for itself: it notes when it ran and the deadline it got, and chunks can run to that deadline.
const h = vi.hoisted(() => ({
  calls: [] as { step: string; at: number; deadline?: number }[],
  chunksToDeadline: false,
}));
const note = (step: string) => async (_env: unknown, opts?: { deadline?: number } | number) => {
  h.calls.push({ step, at: Date.now(), ...(typeof opts === 'object' && { deadline: opts.deadline }) });
};
vi.mock('../src/keeper/run', () => ({ runKeeper: (...a: [unknown, { deadline?: number }]) => note('keeper')(...a) }));
vi.mock('../src/vaults/run', () => ({ runVaultRates: (...a: [unknown, { deadline?: number }]) => note('vaults')(...a) }));
vi.mock('../src/trims/run', () => ({ runTrims: (...a: [unknown, { deadline?: number }]) => note('trims')(...a) }));
vi.mock('../src/rates/run', () => ({ runRates: (...a: [unknown, { deadline?: number }]) => note('rates')(...a) }));
vi.mock('../src/alerts/run', () => ({
  runAlerts: async (env: unknown, t: number) => {
    await note('alerts')(env, t);
    console.log('[alerts] ran');
  },
}));
vi.mock('../src/chunks/run', () => ({
  runChunks: async (env: unknown, opts: { deadline?: number }) => {
    await note('chunks')(env, opts);
    // Just past it, as a real run's last receipt wait ends.
    if (h.chunksToDeadline) await new Promise((r) => setTimeout(r, Math.max(0, opts.deadline! - Date.now()) + 1));
  },
}));

/** 2026-10-21 12:40 UTC, an alerts minute. */
const AT_40 = Date.UTC(2026, 9, 21, 12, 40);
const MIN = 60_000;

beforeEach(() => {
  vi.useFakeTimers({ now: AT_40 });
  h.calls.length = 0;
  h.chunksToDeadline = false;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The chain for the cron minute `t`, with fake time moving a second at a time until it is done. */
async function chain(kv: FakeKv, t: number) {
  vi.setSystemTime(t);
  let done = false;
  const run = runChain({ KEEPER: asKv(kv) } as Env, t).then(() => (done = true));
  while (!done) await vi.advanceTimersByTimeAsync(1_000);
  await run;
}
const ran = (step: string) => h.calls.filter((c) => c.step === step);

describe("the alerts keep their time in a busy minute's chain", () => {
  it('runs them at :40 though the chunk fills run to their deadline', async () => {
    h.chunksToDeadline = true;
    await chain(fakeKv(), AT_40);
    expect(ran('alerts')).toHaveLength(1);
    expect(vi.mocked(console.log).mock.calls.some((c) => String(c[0]).startsWith('[alerts]'))).toBe(true);
    // The fills and rates end early enough to leave the alerts their whole budget.
    expect(ran('chunks')[0]!.deadline).toBeLessThanOrEqual(AT_40 + CHAIN_DEADLINE_MS - ALERTS_RUN_BUDGET_MS);
    expect(ran('alerts')[0]!.at).toBeLessThanOrEqual(AT_40 + CHAIN_DEADLINE_MS - ALERTS_RUN_BUDGET_MS);
  });

  it('gives the fills the whole chain off the alerts minutes', async () => {
    await chain(fakeKv(), AT_40 + 2 * MIN);
    expect(ran('alerts')).toEqual([]);
    expect(ran('chunks')[0]!.deadline).toBe(AT_40 + 2 * MIN + CHAIN_DEADLINE_MS);
  });

  it('runs them the next minute when the last run still held the lease at :40', async () => {
    const kv = fakeKv();
    await chain(kv, AT_40 - 5 * MIN);
    expect(ran('alerts')).toHaveLength(1);
    await kv.put('keeper:lease:v1', JSON.stringify({ id: 'earlier', until: AT_40 + 30_000 }));
    await chain(kv, AT_40);
    expect(ran('alerts')).toHaveLength(1);
    await kv.delete('keeper:lease:v1');
    await chain(kv, AT_40 + MIN);
    expect(ran('alerts')).toHaveLength(2);
    // Then every five minutes again, and not the minute after one that ran.
    await chain(kv, AT_40 + 2 * MIN);
    expect(ran('alerts')).toHaveLength(2);
    await chain(kv, AT_40 + 5 * MIN);
    expect(ran('alerts')).toHaveLength(3);
  });
});
