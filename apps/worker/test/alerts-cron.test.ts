import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// The alerts cron under pressure: a per-run budget of sends and time with a rotating start, private chats first,
// chats that keep failing backed off then dropped, and Telegram's 429 retry_after obeyed.

const health = vi.hoisted(() => ({ positions: new Map<string, PositionHealth[]>(), onRead: undefined as (() => void) | undefined }));
vi.mock('../src/alerts/chain', () => ({
  alertsChains: () => [{ chain: { id: 46630, kvPrefix: '' }, d: { chainId: 46630, markets: [] } }],
  alertsClient: () => ({}),
  readHealth: async (_client: unknown, _d: unknown, addresses: string[]) => {
    health.onRead?.();
    return { byAddress: new Map(addresses.map((a) => [a, health.positions.get(a) ?? []])), errors: [] };
  },
  readOpenPositions: async () => ({ positions: [], incomplete: false }),
}));

const { ALERTS_RUN_BUDGET_MS, alertsDue, MAX_SEND_FAILURES } = await import('../src/alerts/config');
const { runAlerts } = await import('../src/alerts/run');
const { getSubscription, putSubscription } = await import('../src/alerts/store');

const ADDRESS = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7';
const MIN = 60_000;
const T0 = 1_791_780_000_000;
const low = (): PositionHealth[] => [{ symbol: 'MSTR', open: true, healthFactor: 1.04, leverage: 4.1, distanceToLiquidation: 0.04 }];

let now: number;
let kv: FakeKv;
let env: Env;
let sent: number[];
/** Telegram's answer to the next sends, by chat id; default ok. */
let answer: (chatId: number) => Response;

beforeEach(() => {
  now = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  kv = fakeKv(() => now);
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  sent = [];
  answer = () => Response.json({ ok: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const chatId = JSON.parse(String(init?.body)).chat_id as number;
    sent.push(chatId);
    return answer(chatId);
  });
  health.positions.set(ADDRESS, low());
});
afterEach(() => {
  vi.restoreAllMocks();
  health.positions.clear();
  health.onRead = undefined;
});

const subscribe = (...chatIds: number[]) =>
  Promise.all(chatIds.map((chatId) => putSubscription(asKv(kv), { chatId, address: ADDRESS, threshold: 1.15, below: {} })));

describe('runAlerts under pressure', () => {
  it('messages private chats before groups', async () => {
    await subscribe(-1001, -1002, 5, 6);
    await runAlerts(env, now);
    expect(sent.slice(0, 2).every((id) => id > 0)).toBe(true);
    expect(sent).toHaveLength(4);
  });

  it('stops at its send budget, and the next run starts where it stopped', async () => {
    await subscribe(1, 2, 3, 4, 5);
    expect(await runAlerts(env, now, { maxSends: 2 })).toMatchObject({ alerted: 2, deferred: 3 });
    now += 5 * MIN;
    expect(await runAlerts(env, now, { maxSends: 2 })).toMatchObject({ alerted: 2, deferred: 1 });
    now += 5 * MIN;
    expect(await runAlerts(env, now, { maxSends: 2 })).toMatchObject({ alerted: 1, deferred: 0 });
    expect([...sent].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('stops starting sends past its time budget', async () => {
    await subscribe(1, 2, 3);
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).chat_id);
      now += 15_000; // a slow Telegram
      return Response.json({ ok: true });
    });
    expect(await runAlerts(env, now, { budgetMs: 20_000 })).toMatchObject({ alerted: 2, deferred: 1 });
  });

  it('counts its time budget from the first send, so slow reads still let alerts out', async () => {
    await subscribe(1, 2, 3);
    health.onRead = () => (now += ALERTS_RUN_BUDGET_MS + 5_000); // the RPC hangs, then the fallback answers
    for (let run = 0; run < 2; run++) {
      expect(await runAlerts(env, now)).toMatchObject({ alerted: run ? 0 : 3, deferred: 0 });
      now += 5 * MIN;
    }
    expect(sent).toEqual([1, 2, 3]);
  });

  it("stops sending when Telegram says to wait, leaving the rest for after retry_after", async () => {
    await subscribe(1, 2, 3);
    answer = () => Response.json({ ok: false, description: 'Too Many Requests: retry after 3600', parameters: { retry_after: 3600 } }, { status: 429 });
    const first = await runAlerts(env, now);
    expect(sent).toHaveLength(1);
    expect(first).toMatchObject({ alerted: 0, deferred: 3 });
    expect(first.errors.join()).toContain('rate limited for 3600 s');
    expect((await getSubscription(asKv(kv), 1))?.below).toEqual({}); // untouched: it alerts once allowed

    answer = () => Response.json({ ok: true });
    now += 5 * MIN;
    expect(await runAlerts(env, now)).toMatchObject({ alerted: 0, deferred: 3 });
    expect(sent).toHaveLength(1);
    now += 60 * MIN;
    expect(await runAlerts(env, now)).toMatchObject({ alerted: 3, deferred: 0 });
  });

  it('backs off a chat whose sends keep failing, then drops it', async () => {
    await subscribe(1);
    answer = () => Response.json({ ok: false, description: 'Bad Gateway' }, { status: 502 });
    const at: number[] = [];
    let dropped = 0;
    for (let run = 0; run < 12 * 24 * 2; run++) {
      const before = sent.length;
      dropped += (await runAlerts(env, now)).dropped;
      if (sent.length > before) at.push(now);
      now += 5 * MIN;
    }
    expect(at).toHaveLength(MAX_SEND_FAILURES);
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(gaps.every((g, i) => i === 0 || g >= gaps[i - 1]!)).toBe(true);
    expect(gaps[gaps.length - 1]).toBeGreaterThan(gaps[0]!);
    expect(dropped).toBe(1);
    expect(await getSubscription(asKv(kv), 1)).toBeNull();
  });

  it('forgets past failures once a send goes through', async () => {
    await subscribe(1);
    answer = () => Response.json({ ok: false, description: 'Bad Gateway' }, { status: 502 });
    await runAlerts(env, now);
    answer = () => Response.json({ ok: true });
    now += 5 * MIN;
    expect(await runAlerts(env, now)).toMatchObject({ alerted: 1 });
    expect(await getSubscription(asKv(kv), 1)).toEqual({ chatId: 1, address: ADDRESS, threshold: 1.15, below: { MSTR: now }, touchedAt: now });
  });

  it('follows a group that became a supergroup, and sends there', async () => {
    await subscribe(-100);
    answer = (chatId) =>
      chatId === -100
        ? Response.json({ ok: false, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -100999 } }, { status: 400 })
        : Response.json({ ok: true });
    expect(await runAlerts(env, now)).toMatchObject({ alerted: 1, dropped: 0 });
    expect(sent).toEqual([-100, -100999]);
    expect(await getSubscription(asKv(kv), -100)).toBeNull();
    expect(await getSubscription(asKv(kv), -100999)).toMatchObject({ below: { MSTR: now } });
  });
});

describe('alertsDue', () => {
  it('is true on every fifth minute, for running the alerts as the keeper cron\'s last step', () => {
    expect(alertsDue(Date.UTC(2026, 9, 21, 10, 5, 0))).toBe(true);
    expect(alertsDue(Date.UTC(2026, 9, 21, 10, 0, 30))).toBe(true);
    expect(alertsDue(Date.UTC(2026, 9, 21, 10, 6, 0))).toBe(false);
  });
});
