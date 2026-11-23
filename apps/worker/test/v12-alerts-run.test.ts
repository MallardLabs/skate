// The alerts cron with v12's move nudges: a delisting is messaged once per subscriber and market, persisted in KV, and
// heard again only after the market is listed again; cheaper-market hints only with ALERTS_MOVE_HINTS.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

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

const { runAlerts } = await import('../src/alerts/run');
const { getSubscription, putSubscription } = await import('../src/alerts/store');

const ADDRESS = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7';
const T0 = 1_791_780_000_000;
const DAY = 86_400_000;

const galaxy = (extra: Partial<PositionHealth> = {}): PositionHealth => ({
  symbol: 'NVDA',
  label: 'NVDA Galaxy',
  key: 'NVDA-galaxy',
  open: true,
  healthFactor: 2,
  leverage: 2,
  distanceToLiquidation: 0.5,
  listed: true,
  ...extra,
});
const closing = { listed: false, move: { reason: 'delisted' as const, to: 'NVDA Thesis', saving: -0.01 } };

let now: number;
let kv: FakeKv;
let env: Env;
let texts: string[];

beforeEach(() => {
  now = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  kv = fakeKv(() => now);
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  texts = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    texts.push(JSON.parse(String(init?.body)).text as string);
    return Response.json({ ok: true });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  health.positions.clear();
});

const subscribe = () => putSubscription(asKv(kv), { chatId: 42, address: ADDRESS, threshold: 1.15, below: {} });

describe('delisting alerts', () => {
  it('message a holder once when their market closes, naming where to move', async () => {
    await subscribe();
    health.positions.set(ADDRESS, [galaxy(closing)]);
    expect((await runAlerts(env, now)).alerted).toBe(1);
    expect(texts).toEqual(['NVDA Galaxy is closing. Move to NVDA Thesis in skate9.\nhttps://skate.mallard.workers.dev/portfolio']);
    expect((await getSubscription(asKv(kv), 42))!.moved).toEqual({ 'closing:NVDA-galaxy': T0 });

    // Every later run while it stays closing: quiet.
    for (let i = 1; i <= 3; i++) {
      now = T0 + i * DAY;
      await runAlerts(env, now);
    }
    expect(texts).toHaveLength(1);

    // Listed again, then delisted again: heard anew.
    health.positions.set(ADDRESS, [galaxy()]);
    now = T0 + 5 * DAY;
    await runAlerts(env, now);
    expect((await getSubscription(asKv(kv), 42))!.moved).toBeUndefined();
    health.positions.set(ADDRESS, [galaxy(closing)]);
    now = T0 + 6 * DAY;
    await runAlerts(env, now);
    expect(texts).toHaveLength(2);
  });

  it('stay due when the send fails, and go out on the next run', async () => {
    await subscribe();
    health.positions.set(ADDRESS, [galaxy(closing)]);
    vi.mocked(globalThis.fetch).mockImplementationOnce(async () => Response.json({ ok: false, error_code: 500, description: 'boom' }, { status: 500 }));
    await runAlerts(env, now);
    expect((await getSubscription(asKv(kv), 42))!.moved).toBeUndefined();
    now = T0 + 6 * 60 * 60 * 1000;
    await runAlerts(env, now);
    expect(texts.at(-1)).toContain('NVDA Galaxy is closing.');
    expect((await getSubscription(asKv(kv), 42))!.moved).toEqual({ 'closing:NVDA-galaxy': now });
  });
});

describe('cheaper-market hints', () => {
  const cheaper = { move: { reason: 'cheaper' as const, to: 'NVDA Thesis', saving: 0.012 } };

  it('are off unless ALERTS_MOVE_HINTS is "1", then weekly', async () => {
    await subscribe();
    health.positions.set(ADDRESS, [galaxy(cheaper)]);
    await runAlerts(env, now);
    expect(texts).toEqual([]);

    const on = { ...env, ALERTS_MOVE_HINTS: '1' };
    await runAlerts(on, now);
    expect(texts).toEqual(['Save 1.2% on NVDA Galaxy. Move to NVDA Thesis in skate9.\nhttps://skate.mallard.workers.dev/portfolio']);
    now = T0 + 3 * DAY;
    await runAlerts(on, now);
    expect(texts).toHaveLength(1);
    now = T0 + 7 * DAY;
    await runAlerts(on, now);
    expect(texts).toHaveLength(2);
  });
});
