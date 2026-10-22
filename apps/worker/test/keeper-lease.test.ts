import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import type { Env } from '../src/env';
import worker from '../src/index';
import * as schedule from '../src/keeper/schedule';
import { keeperStore } from '../src/state';
import { asKv, fakeKv } from './fake-kv';

const T = 1_791_780_000_000;
const LEASE_KEY = 'keeper:lease:v1';

beforeEach(() => clearMemoryCache());

/** The Worker's minute cron, waited out. */
async function scheduled(env: Env, scheduledTime = T) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
  await worker.scheduled!({ cron: '* * * * *', scheduledTime, type: 'scheduled', noRetry: () => {} } as never, env, ctx);
  await Promise.all(pending);
}
afterEach(() => vi.restoreAllMocks());

describe('one keeper chain at a time (B:L-29, A:H624)', () => {
  it('takes the lease, refuses it to another run while held, and gives it up when released or expired', async () => {
    let now = T;
    const store = keeperStore({ KEEPER: asKv(fakeKv(() => now)) });
    const first = await schedule.takeLease(store, 'run-1', now);
    expect(first).not.toBeNull();
    expect(await schedule.takeLease(store, 'run-2', now + 30_000)).toBeNull();
    await first!.release();
    expect(await schedule.takeLease(store, 'run-2', now + 31_000)).not.toBeNull();
    now += 31_000 + schedule.LEASE_TTL_S * 1000;
    expect(await schedule.takeLease(store, 'run-3', now)).not.toBeNull();
  });

  it('skips a whole minute while the last one still runs', async () => {
    const kv = fakeKv();
    await kv.put(LEASE_KEY, JSON.stringify({ id: 'earlier', until: Date.now() + 60_000 }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await scheduled({ KEEPER: asKv(kv) });
    expect(log.mock.calls.filter((c) => /^\[(keeper|rates)\]/.test(String(c[0])))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipped'));
  });

  it('lets the lease go when the chain is done', async () => {
    const kv = fakeKv();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await scheduled({ KEEPER: asKv(kv) });
    expect(kv.ops).toContain(`put ${LEASE_KEY}`);
    expect(kv.store.has(LEASE_KEY)).toBe(false);
  });
});

describe("the minute's deadline (A:H624)", () => {
  it('starts no step once the chain is out of time', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi.fn(async () => undefined);
    await schedule.step('trims', run, Date.now() - 1);
    expect(run).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[trims] skipped: the minute is out of time');
  });

  it('leaves the chain under a minute', () => {
    expect(schedule.CHAIN_DEADLINE_MS).toBeLessThan(55_000);
  });
});
