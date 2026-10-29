import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import { getSubscription, putSubscription } from '../src/alerts/store';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// The chain side is mocked: these tests cover the run loop (state, sends, cooldown, cleanup), not RPC reads.
const health = vi.hoisted(() => ({ positions: new Map<string, PositionHealth[]>() }));
vi.mock('../src/alerts/chain', () => ({
  alertsChains: () => [{ chain: { id: 46630, kvPrefix: '' }, d: { chainId: 46630, markets: [] } }],
  alertsClient: () => ({}),
  readHealth: async (_client: unknown, _d: unknown, addresses: string[]) => ({
    byAddress: new Map(addresses.map((a) => [a, health.positions.get(a) ?? []])),
    errors: [],
  }),
  readOpenPositions: async () => ({ positions: [], incomplete: false }),
}));

const { REMIND_AFTER_MS } = await import('../src/alerts/config');
const { runAlerts } = await import('../src/alerts/run');

const ADDRESS = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7';
const T0 = 1_791_780_000_000;
const pos = (symbol: string, healthFactor: number): PositionHealth => ({
  symbol,
  open: true,
  healthFactor,
  leverage: 4.1,
  distanceToLiquidation: 0.04,
});

let kv: FakeKv;
let env: Env;
let sent: { url: string; body: { chat_id: number; text: string } }[];
let telegramStatus: number;

beforeEach(async () => {
  kv = fakeKv();
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  sent = [];
  telegramStatus = 200;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const body = telegramStatus === 200 ? { ok: true } : { ok: false, description: 'Forbidden: bot was blocked by the user' };
    return new Response(JSON.stringify(body), { status: telegramStatus });
  });
  await putSubscription(asKv(kv), { chatId: 42, address: ADDRESS, threshold: 1.15, below: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  health.positions.clear();
});

describe('runAlerts', () => {
  it('alerts once on the crossing, stays quiet during the cooldown, then reminds', async () => {
    health.positions.set(ADDRESS, [pos('MSTR', 1.04), pos('NVDA', 1.8)]);

    expect(await runAlerts(env, T0)).toMatchObject({ subscriptions: 1, alerted: 1, dropped: 0, errors: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://api.telegram.org/bot123:abc/sendMessage');
    expect(sent[0]!.body).toMatchObject({
      chat_id: 42,
      text: 'MSTR 4.1× long: health 1.04. 4% from liquidation.\nhttps://skate.mallard.workers.dev/portfolio',
    });
    expect((await getSubscription(asKv(kv), 42))?.below).toEqual({ MSTR: T0 });

    const writes = kv.ops.filter((o) => o.startsWith('put')).length;
    expect(await runAlerts(env, T0 + 5 * 60_000)).toMatchObject({ alerted: 0 });
    expect(sent).toHaveLength(1);
    expect(kv.ops.filter((o) => o.startsWith('put')).length).toBe(writes); // nothing changed, nothing written

    expect(await runAlerts(env, T0 + REMIND_AFTER_MS)).toMatchObject({ alerted: 1 });
    expect(sent).toHaveLength(2);
  });

  it('re-arms after recovery and alerts on the next drop', async () => {
    health.positions.set(ADDRESS, [pos('MSTR', 1.1)]);
    await runAlerts(env, T0);
    health.positions.set(ADDRESS, [pos('MSTR', 1.3)]);
    await runAlerts(env, T0 + 5 * 60_000);
    expect((await getSubscription(asKv(kv), 42))?.below).toEqual({});
    health.positions.set(ADDRESS, [pos('MSTR', 1.12)]);
    await runAlerts(env, T0 + 10 * 60_000);
    expect(sent).toHaveLength(2);
  });

  it('drops the subscription when the chat has blocked the bot', async () => {
    health.positions.set(ADDRESS, [pos('MSTR', 1.04)]);
    telegramStatus = 403;
    expect(await runAlerts(env, T0)).toMatchObject({ alerted: 0, dropped: 1 });
    expect(await getSubscription(asKv(kv), 42)).toBeNull();
  });

  it('retries next run when a send fails', async () => {
    health.positions.set(ADDRESS, [pos('MSTR', 1.04)]);
    telegramStatus = 502;
    expect((await runAlerts(env, T0)).errors).toHaveLength(1);
    expect((await getSubscription(asKv(kv), 42))?.below).toEqual({});
    telegramStatus = 200;
    expect(await runAlerts(env, T0 + 5 * 60_000)).toMatchObject({ alerted: 1 });
  });

  it('does nothing without subscriptions or without config', async () => {
    expect(await runAlerts({}, T0)).toMatchObject({ skipped: 'alerts not configured' });
    await kv.delete('sub:42');
    expect(await runAlerts(env, T0)).toMatchObject({ subscriptions: 0, alerted: 0 });
    expect(sent).toHaveLength(0);
  });
});
