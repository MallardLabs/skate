import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// A /stop, a removal, a signed unlink or a level change that lands while the alerts run reads the chain: the run must
// not alert at the old terms, nor write the subscription it listed back over the change.

const health = vi.hoisted(() => ({
  positions: new Map<string, PositionHealth[]>(),
  /** Runs inside the first read, as a webhook or signed request would land while the run waits on the RPC. */
  during: undefined as (() => Promise<unknown>) | undefined,
}));
vi.mock('../src/alerts/chain', () => ({
  alertsChains: () => [{ chain: { id: 46630, kvPrefix: '' }, d: { chainId: 46630, markets: [] } }],
  alertsClient: () => ({}),
  readHealth: async (_client: unknown, _d: unknown, addresses: string[]) => {
    const during = health.during;
    health.during = undefined;
    await during?.();
    return { byAddress: new Map(addresses.map((a) => [a, health.positions.get(a) ?? []])), errors: [] };
  },
  readOpenPositions: async () => ({ positions: [], incomplete: false }),
}));

const { CHANGE_TTL_S, SUB_TTL_S } = await import('../src/alerts/config');
const { runAlerts } = await import('../src/alerts/run');
const { getSubscription, putSubscription, setThresholdOf, unlinkAddress } = await import('../src/alerts/store');
const { handleUpdate } = await import('../src/alerts/telegram');

const ADDRESS = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7';
const T0 = 1_791_780_000_000;
const DAY = 24 * 3600 * 1000;
const at = (healthFactor: number): PositionHealth[] => [{ symbol: 'MSTR', open: true, healthFactor, leverage: 4.1, distanceToLiquidation: 0.04 }];

let now: number;
let kv: FakeKv;
let env: Env;
let sent: number[];

beforeEach(() => {
  now = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  kv = fakeKv(() => now);
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  sent = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).chat_id as number);
    return Response.json({ ok: true });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  health.positions.clear();
  health.during = undefined;
});

/** Linked long enough ago that the run applies no unlinked: or level: record to it. */
const subscribe = (chatId: number) =>
  putSubscription(asKv(kv), { chatId, address: ADDRESS, threshold: 1.15, below: {}, linkedAt: now - CHANGE_TTL_S * 1000 - 1 });
const webhook = (update: object) => handleUpdate({ update_id: 1, ...update }, { kv: asKv(kv), readPositions: async () => ({ positions: [], incomplete: false }) }, now);

describe('a change that lands while the alerts run reads the chain', () => {
  it.each([
    ['/stop', (chatId: number) => webhook({ message: { chat: { id: chatId }, text: '/stop' } })],
    ['the bot removed from the chat', (chatId: number) => webhook({ my_chat_member: { chat: { id: chatId }, new_chat_member: { status: 'kicked' } } })],
    ['a signed unlink', () => unlinkAddress(asKv(kv), ADDRESS, now)],
  ])('%s: no alert, and the subscription stays gone', async (_name, revoke) => {
    await subscribe(1);
    health.positions.set(ADDRESS, at(1.04));
    health.during = () => revoke(1);
    await runAlerts(env, now);
    expect(sent).toEqual([]);
    expect(await getSubscription(asKv(kv), 1)).toBeNull();
  });

  it('a signed level change: no alert at the old level, and the new level stays', async () => {
    await subscribe(1);
    health.positions.set(ADDRESS, at(1.1)); // below 1.15, above 1.05
    health.during = () => setThresholdOf(asKv(kv), ADDRESS, 1.05, now);
    await runAlerts(env, now);
    expect(sent).toEqual([]);
    expect(await getSubscription(asKv(kv), 1)).toMatchObject({ threshold: 1.05, below: {} });
  });

  it("a /stop isn't undone by the run renewing a subscription near its end", async () => {
    await subscribe(1);
    now += SUB_TTL_S * 1000 - 2 * DAY; // inside the renew window
    health.positions.set(ADDRESS, at(1.6)); // open, nothing due
    health.during = () => webhook({ message: { chat: { id: 1 }, text: '/stop' } });
    await runAlerts(env, now);
    expect(await getSubscription(asKv(kv), 1)).toBeNull();
  });

  it("a failed send's backoff isn't written over a /stop", async () => {
    await subscribe(1);
    health.positions.set(ADDRESS, at(1.04));
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      await webhook({ message: { chat: { id: 1 }, text: '/stop' } }); // lands while Telegram answers
      return Response.json({ ok: false, description: 'Bad Gateway' }, { status: 502 });
    });
    await runAlerts(env, now);
    expect(await getSubscription(asKv(kv), 1)).toBeNull();
  });

  it('costs no KV read for a subscription with nothing to send or write', async () => {
    await Promise.all([1, 2, 3].map(subscribe));
    health.positions.set(ADDRESS, at(1.6));
    kv.ops.length = 0;
    await runAlerts(env, now);
    expect(kv.ops.filter((o) => o.startsWith('get sub:'))).toEqual([]);
  });

  /** Linked a second ago: the run first applies the wallet's unlinked: and level: records to it. */
  const subscribeNow = () => putSubscription(asKv(kv), { chatId: 1, address: ADDRESS, threshold: 1.15, below: {}, linkedAt: now - 1_000 });
  /** Runs `during` as the run reads the wallet's level: record (KV's list() can also still show a key just deleted). */
  const whileApplying = (during: () => Promise<unknown>) => {
    const get = kv.get;
    kv.get = async (key) => {
      if (key.startsWith('level:')) {
        kv.get = get;
        await during();
      }
      return get(key);
    };
  };

  it("a /stop on a just-linked subscription isn't undone by the level change the run applies (2026-10-29 S-03)", async () => {
    await subscribeNow();
    await kv.put(`level:${ADDRESS}`, JSON.stringify({ threshold: 1.05, at: now - 500 }), { expirationTtl: CHANGE_TTL_S });
    whileApplying(() => webhook({ message: { chat: { id: 1 }, text: '/stop' } }));
    health.positions.set(ADDRESS, at(1.04));
    await runAlerts(env, now);
    expect(sent).toEqual([]);
    expect(await getSubscription(asKv(kv), 1)).toBeNull();
  });

  it('a new link in a just-linked chat stays when the run applies an unlink to the old one (2026-10-29 S-03)', async () => {
    await subscribeNow();
    await kv.put(`unlinked:${ADDRESS}`, String(now - 500), { expirationTtl: CHANGE_TTL_S });
    whileApplying(() => putSubscription(asKv(kv), { chatId: 1, address: ADDRESS, threshold: 1.25, below: {}, linkedAt: now }));
    await runAlerts(env, now);
    expect(await getSubscription(asKv(kv), 1)).toMatchObject({ threshold: 1.25, linkedAt: now });
  });

  /** Runs `after` once the next list() has answered: KV's list() can still show a key changed in the last minute. */
  const afterList = (after: () => Promise<unknown>) => {
    const list = kv.list;
    kv.list = async (opts) => {
      const page = await list(opts);
      kv.list = list;
      await after();
      return page;
    };
  };

  it("a signed level change doesn't bring back a chat that just stopped (2026-10-29 lead)", async () => {
    await subscribe(1);
    afterList(() => webhook({ message: { chat: { id: 1 }, text: '/stop' } }));
    expect(await setThresholdOf(asKv(kv), ADDRESS, 1.05, now)).toBe(0);
    expect(await getSubscription(asKv(kv), 1)).toBeNull();
  });

  it('a signed level change still reaches a chat whose alert state the cron just wrote', async () => {
    await subscribe(1);
    afterList(async () => putSubscription(asKv(kv), { ...(await getSubscription(asKv(kv), 1))!, below: { MSTR: now } }));
    expect(await setThresholdOf(asKv(kv), ADDRESS, 1.05, now)).toBe(1);
    expect(await getSubscription(asKv(kv), 1)).toMatchObject({ threshold: 1.05, below: {} });
  });

  it("/status renewing the subscription meanwhile doesn't hold the alert back", async () => {
    await subscribe(1);
    health.positions.set(ADDRESS, at(1.04));
    health.during = async () => {
      const sub = (await getSubscription(asKv(kv), 1))!;
      await putSubscription(asKv(kv), sub, now + 1); // what /status writes: the same subscription, touched
    };
    expect(await runAlerts(env, now)).toMatchObject({ alerted: 1 });
    expect(sent).toEqual([1]);
    expect(await getSubscription(asKv(kv), 1)).toMatchObject({ threshold: 1.15, below: { MSTR: now } });
  });
});
