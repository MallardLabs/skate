import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// Subscriptions follow the user: they expire after SUB_TTL_S without activity, the web's off switch and level picker
// reach the worker through signed requests, Telegram's own signals (removed from a chat, group upgrades) are honoured,
// and logs carry no chat ids or addresses.

const health = vi.hoisted(() => ({ positions: new Map<string, PositionHealth[]>() }));
vi.mock('../src/alerts/chain', () => ({
  alertsChains: () => [{ chain: { id: 46630, kvPrefix: '' }, d: { chainId: 46630, markets: [] } }],
  alertsClient: () => ({}),
  alertsVerifier: () => ({ getCode: async () => '0x' }),
  readHealth: async (_client: unknown, _d: unknown, addresses: string[]) => ({
    byAddress: new Map(addresses.map((a) => [a, health.positions.get(a) ?? []])),
    errors: [],
  }),
  readOpenPositions: async (_env: unknown, a: string) => ({ positions: (health.positions.get(a) ?? []).filter((p) => p.open), incomplete: false }),
}));

const { CHANGE_TTL_S, SUB_REFRESH_BEFORE_S, SUB_TTL_S } = await import('../src/alerts/config');
const { resetIsolateLimits } = await import('../src/alerts/limits');
const { alertsMessage } = await import('../src/alerts/message');
const { alertsFetch } = await import('../src/alerts/routes');
const { runAlerts } = await import('../src/alerts/run');
const { createLink, getSubscription, listSubscriptions, putSubscription } = await import('../src/alerts/store');
const { handleUpdate } = await import('../src/alerts/telegram');

const wallet = privateKeyToAccount(`0x${'42'.repeat(32)}`);
const OTHER = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7';
const DOMAIN = 'skate.mallard.workers.dev';
const DAY_MS = 86_400_000;
const pos = (symbol: string, healthFactor: number): PositionHealth => ({ symbol, open: true, healthFactor, leverage: 4.1, distanceToLiquidation: 0.04 });

let now: number;
let kv: FakeKv;
let env: Env;
let sent: { chat_id: number; text: string }[];
beforeEach(() => {
  now = 1_791_780_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  kv = fakeKv(() => now);
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 'webhook-s3cret', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  sent = [];
  resetIsolateLimits();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  health.positions.clear();
});

const expiresIn = (chatId: number) => (kv.store.get(`sub:${chatId}`)!.expiresAt ?? Infinity) - now;
const deps = () => ({ kv: asKv(kv), readPositions: async (a: string) => ({ positions: (health.positions.get(a) ?? []).filter((p) => p.open), incomplete: false }) });
const update = (message: object) => ({ update_id: 1, message: { chat: { id: 42 }, ...message } });

describe('subscription lifetime', () => {
  it('ends SUB_TTL_S after the last activity', async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: wallet.address, threshold: 1.15, below: {} });
    expect(expiresIn(42)).toBe(SUB_TTL_S * 1000);
    now += SUB_TTL_S * 1000;
    expect(await getSubscription(asKv(kv), 42)).toBeNull();
  });

  it('is refreshed by /status', async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: wallet.address, threshold: 1.15, below: {} });
    now += 30 * DAY_MS;
    await handleUpdate(update({ text: '/status' }), deps());
    expect(expiresIn(42)).toBe(SUB_TTL_S * 1000);
  });

  it('is renewed by /status at most once a day, and a failed write never costs the reply', async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: wallet.address, threshold: 1.15, below: {} });
    health.positions.set(wallet.address, [pos('NVDA', 2)]);
    now += 2 * DAY_MS;
    kv.ops.length = 0;
    await handleUpdate(update({ text: '/status' }), deps());
    now += 30_000;
    expect((await handleUpdate(update({ text: '/status' }), deps()))?.text).toContain('NVDA');
    expect(kv.ops.filter((o) => o.startsWith('put'))).toEqual(['put sub:42']);

    // KV refuses a second write to a key within a second, or the day's writes are spent: the status still goes out.
    now += 2 * DAY_MS;
    vi.spyOn(kv, 'put').mockRejectedValueOnce(new Error('KV PUT failed: 429 Too Many Requests'));
    expect((await handleUpdate(update({ text: '/status' }), deps()))?.text).toContain('NVDA');
  });

  it('is refreshed by the cron while the wallet holds a position, and only near its end', async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: wallet.address, threshold: 1.15, below: {} });
    await putSubscription(asKv(kv), { chatId: 7, address: OTHER, threshold: 1.15, below: {} });
    health.positions.set(wallet.address, [pos('NVDA', 2)]);
    await runAlerts(env, now);
    const writes = kv.ops.filter((o) => o.startsWith('put')).length;
    expect(writes).toBe(2); // nothing due yet

    now += SUB_TTL_S * 1000 - SUB_REFRESH_BEFORE_S * 1000 + 1;
    await runAlerts(env, now);
    expect(expiresIn(42)).toBe(SUB_TTL_S * 1000);
    expect(expiresIn(7)).toBeLessThan(SUB_REFRESH_BEFORE_S * 1000); // no position: left to expire
  });

  it('gives a subscription stored without a TTL one', async () => {
    kv.store.set('sub:42', {
      value: JSON.stringify({ chatId: 42, address: wallet.address, threshold: 1.15, below: {} }),
      metadata: { chatId: 42, address: wallet.address, threshold: 1.15, below: {} },
    });
    await runAlerts(env, now);
    expect(expiresIn(42)).toBe(SUB_TTL_S * 1000);
  });
});

describe('signed unlink and level', () => {
  const signed = async (action: 'unlink' | 'threshold', threshold?: number) => {
    const n = (await (await alertsFetch(new Request('https://w.test/v1/alerts/telegram/nonce'), env))!.json()) as { nonce: string; expires: number };
    const message = alertsMessage({ action, domain: DOMAIN, chainId: 46630, address: wallet.address, threshold, nonce: n.nonce, expires: n.expires });
    return { address: wallet.address, ...(threshold !== undefined && { threshold }), domain: DOMAIN, nonce: n.nonce, expires: n.expires, signature: await wallet.signMessage({ message }) };
  };
  const post = async (path: string, body: object) => {
    const text = JSON.stringify(body);
    const req = new Request(`https://w.test${path}`, { method: 'POST', body: text, headers: { 'content-length': String(text.length) } });
    return (await alertsFetch(req, env))!;
  };

  it("POST /v1/alerts/telegram/unlink ends every chat's alerts for the wallet, and its pending links", async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: wallet.address, threshold: 1.15, below: {} });
    await putSubscription(asKv(kv), { chatId: -100, address: wallet.address, threshold: 1.05, below: {} });
    await putSubscription(asKv(kv), { chatId: 7, address: OTHER, threshold: 1.15, below: {} });
    await createLink(asKv(kv), { address: wallet.address, threshold: 1.25 }, now);
    const res = await post('/v1/alerts/telegram/unlink', await signed('unlink'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unlinked: 2 });
    expect((await listSubscriptions(asKv(kv))).map((s) => s.chatId)).toEqual([7]);
    expect([...kv.store.keys()].filter((k) => k.startsWith('link:'))).toEqual([]);
  });

  it('POST /v1/alerts/telegram/threshold changes the level for every chat of the wallet', async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: wallet.address, threshold: 1.15, below: { NVDA: now } });
    const res = await post('/v1/alerts/telegram/threshold', await signed('threshold', 1.25));
    expect(await res.json()).toEqual({ updated: 1 });
    expect(await getSubscription(asKv(kv), 42)).toMatchObject({ threshold: 1.25, below: {} });
    // The signature covers the level: another level with it is refused.
    const body = await signed('threshold', 1.05);
    expect((await post('/v1/alerts/telegram/threshold', { ...body, threshold: 1.25 })).status).toBe(401);
  });

  describe("while KV's list() doesn't show a new key yet", () => {
    /** list() leaves out these keys, as it can for about a minute after a write elsewhere; get() still sees them. */
    let unlisted: Set<string>;
    beforeEach(() => {
      unlisted = new Set();
      const list = kv.list;
      kv.list = async (opts) => {
        const page = await list(opts);
        return { ...page, keys: page.keys.filter((k) => !unlisted.has(k.name)) };
      };
    });
    const start = async (token: string, chatId = 42) => (await handleUpdate({ update_id: 1, message: { chat: { id: chatId }, text: `/start ${token}` } }, deps()))?.text;

    it('turning alerts off still ends a chat that pressed Start just before', async () => {
      health.positions.set(wallet.address, [pos('MSTR', 1.04)]);
      const { token } = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
      now += 60_000;
      await start(token);
      unlisted.add('sub:42');
      now += 20_000;
      expect((await post('/v1/alerts/telegram/unlink', await signed('unlink'))).status).toBe(200);

      unlisted.clear(); // the list catches up before the next run
      now += 5 * 60_000;
      expect(await runAlerts(env, now)).toMatchObject({ alerted: 0 });
      expect(sent).toEqual([]);
      expect(await getSubscription(asKv(kv), 42)).toBeNull();
    });

    it("a link asked for before turning alerts off doesn't start them", async () => {
      const { token } = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
      unlisted.add(`link:${token}`);
      now += 20_000;
      await post('/v1/alerts/telegram/unlink', await signed('unlink'));
      now += 60_000;
      expect(await start(token)).toBe('That link has expired. Open Skate and turn on alerts again.');
      expect(await getSubscription(asKv(kv), 42)).toBeNull();

      // A link asked for after it works.
      now += 1_000;
      const again = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
      expect(await start(again.token)).toContain('Alerts on');
      now += 5 * 60_000;
      await runAlerts(env, now);
      expect(await getSubscription(asKv(kv), 42)).not.toBeNull();
    });

    it('a level change still reaches a chat that pressed Start just before, or presses it after', async () => {
      const { token } = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
      const pending = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
      now += 60_000;
      await start(token);
      unlisted.add('sub:42');
      now += 20_000;
      expect((await post('/v1/alerts/telegram/threshold', await signed('threshold', 1.25))).status).toBe(200);
      expect(await start(pending.token, 7)).toContain('below health 1.25');

      unlisted.clear();
      now += 5 * 60_000;
      await runAlerts(env, now);
      expect(await getSubscription(asKv(kv), 42)).toMatchObject({ threshold: 1.25 });
      expect(await getSubscription(asKv(kv), 7)).toMatchObject({ threshold: 1.25 });
    });

    it('the cron reads those changes only for chats linked in the last CHANGE_TTL_S', async () => {
      const { token } = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
      await start(token);
      await runAlerts(env, now);
      const changeReads = () => kv.ops.filter((o) => /^get (unlinked|level):/.test(o));
      expect(changeReads()).toHaveLength(4); // two at /start, two in the run
      kv.ops.length = 0;
      now += CHANGE_TTL_S * 1000;
      await runAlerts(env, now);
      expect(changeReads()).toEqual([]);
    });
  });

  it('GET /v1/alerts/telegram/link?token= says whether Start was pressed', async () => {
    const state = async (token: string) => (await (await alertsFetch(new Request(`https://w.test/v1/alerts/telegram/link?token=${token}`), env))!.json()) as { status: string };
    const { token } = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
    expect(await state(token)).toEqual({ status: 'pending' });
    await handleUpdate(update({ text: `/start ${token}` }), deps());
    expect(await state(token)).toEqual({ status: 'linked' });
    expect(await state('x'.repeat(32))).toEqual({ status: 'expired' });
    expect(await state('bad')).toEqual({ status: 'expired' });
  });
});

describe("Telegram's own signals", () => {
  it('drops the subscription when the bot is removed from the chat or blocked', async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: wallet.address, threshold: 1.15, below: {} });
    const member = (status: string) => ({ update_id: 2, my_chat_member: { chat: { id: 42 }, new_chat_member: { status } } });
    expect(await handleUpdate(member('member'), deps())).toBeNull();
    expect(await getSubscription(asKv(kv), 42)).not.toBeNull();
    expect(await handleUpdate(member('kicked'), deps())).toBeNull();
    expect(await getSubscription(asKv(kv), 42)).toBeNull();
  });

  it('moves the subscription when a group becomes a supergroup', async () => {
    await putSubscription(asKv(kv), { chatId: -100, address: wallet.address, threshold: 1.05, below: {} });
    await handleUpdate({ update_id: 3, message: { chat: { id: -100 }, migrate_to_chat_id: -1001234 } }, deps());
    expect(await getSubscription(asKv(kv), -100)).toBeNull();
    expect(await getSubscription(asKv(kv), -1001234)).toMatchObject({ chatId: -1001234, address: wallet.address, threshold: 1.05 });
  });

  it('/start names the wallet it replaces in that chat', async () => {
    await putSubscription(asKv(kv), { chatId: 42, address: OTHER, threshold: 1.15, below: {} });
    const { token } = await createLink(asKv(kv), { address: wallet.address, threshold: 1.15 }, now);
    const r = await handleUpdate(update({ text: `/start ${token}` }), deps());
    expect(r?.text).toContain('No longer watching 0x48b8…9cF7.');
  });
});

describe('logs', () => {
  it('carry no chat ids or addresses', async () => {
    await putSubscription(asKv(kv), { chatId: 987654321, address: wallet.address, threshold: 1.15, below: {} });
    health.positions.set(wallet.address, [pos('MSTR', 1.04)]);
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({ ok: false, description: 'Bad Gateway' }, { status: 502 }));
    const summary = await runAlerts(env, now);
    expect(summary.errors).toHaveLength(1);
    const logged = vi.mocked(console.log).mock.calls.flat().join('\n') + summary.errors.join('\n');
    expect(logged).not.toContain('987654321');
    expect(logged).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(summary.errors[0]).toMatch(/^chat #[0-9a-f]{8}: Bad Gateway$/);
  });
});
