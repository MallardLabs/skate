import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALERTS_CRON, LINK_RATE_LIMIT, REMIND_AFTER_MS, thresholdFor, THRESHOLDS, YIELD_THRESHOLDS, yieldThreshold } from '../src/alerts/config';
import {
  alertMessage,
  checkSubscription,
  describePosition,
  evaluateHealth,
  parseCommand,
  statusMessage,
  type PositionHealth,
} from '../src/alerts/rules';
import {
  consumeLink,
  createLink,
  getSubscription,
  listSubscriptions,
  newToken,
  overRateLimit,
  putSubscription,
  type Subscription,
} from '../src/alerts/store';
import { handleUpdate, verifyWebhookSecret, type UpdateDeps } from '../src/alerts/telegram';
import { alertsLinkMessage, LINK_SIGNATURE_MAX_S } from '../src/alerts/message';
import type { Env } from '../src/env';
import worker from '../src/index';
import { privateKeyToAccount } from 'viem/accounts';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

const ADDRESS = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7';
const T0 = 1_791_780_000_000;
const HOUR = 3_600_000;

const pos = (symbol: string, healthFactor: number, extra: Partial<PositionHealth> = {}): PositionHealth => ({
  symbol,
  open: true,
  healthFactor,
  leverage: 4.1,
  distanceToLiquidation: 0.04,
  ...extra,
});

afterEach(() => vi.restoreAllMocks());

describe('evaluateHealth', () => {
  it('alerts when health first drops below the threshold', () => {
    expect(evaluateHealth(1.2, 1.15, undefined, T0)).toEqual({ alert: false, lastAlertAt: undefined });
    expect(evaluateHealth(1.14, 1.15, undefined, T0)).toEqual({ alert: true, lastAlertAt: T0 });
  });

  it('stays quiet while still below, then reminds after the cooldown', () => {
    expect(evaluateHealth(1.1, 1.15, T0, T0 + HOUR)).toEqual({ alert: false, lastAlertAt: T0 });
    expect(evaluateHealth(1.02, 1.15, T0, T0 + REMIND_AFTER_MS - 1)).toEqual({ alert: false, lastAlertAt: T0 });
    expect(evaluateHealth(1.1, 1.15, T0, T0 + REMIND_AFTER_MS)).toEqual({
      alert: true,
      lastAlertAt: T0 + REMIND_AFTER_MS,
    });
  });

  it('re-arms only after a clear recovery, so jitter around the threshold cannot spam', () => {
    // Back above, but within the 0.02 margin: keep the state, no alert on the next dip.
    expect(evaluateHealth(1.16, 1.15, T0, T0 + HOUR)).toEqual({ alert: false, lastAlertAt: T0 });
    expect(evaluateHealth(1.14, 1.15, T0, T0 + 2 * HOUR).alert).toBe(false);
    // Clearly recovered: re-armed, so the next drop alerts at once.
    expect(evaluateHealth(1.17, 1.15, T0, T0 + HOUR)).toEqual({ alert: false, lastAlertAt: undefined });
    expect(evaluateHealth(1.14, 1.15, undefined, T0 + 2 * HOUR).alert).toBe(true);
  });

  it('treats a closed position (no debt) as recovered', () => {
    expect(evaluateHealth(Number.POSITIVE_INFINITY, 1.05, T0, T0 + HOUR)).toEqual({ alert: false, lastAlertAt: undefined });
  });
});

describe('checkSubscription', () => {
  it('collects alerts and reports whether the state needs a write', () => {
    const sub = { threshold: 1.15 as const, below: { NVDA: T0 } };
    const r = checkSubscription(sub, [pos('MSTR', 1.04), pos('NVDA', 1.1), pos('TSLA', 2)], T0 + HOUR);
    expect(r.alerts.map((p) => p.symbol)).toEqual(['MSTR']);
    expect(r.below).toEqual({ NVDA: T0, MSTR: T0 + HOUR });
    expect(r.changed).toBe(true);

    expect(checkSubscription({ threshold: 1.15, below: r.below }, [pos('MSTR', 1.05), pos('NVDA', 1.1)], T0 + 2 * HOUR)).toEqual({
      alerts: [],
      below: r.below,
      changed: false,
    });
  });

  it('keeps the state of markets that could not be read, and clears recovered ones', () => {
    const r = checkSubscription({ threshold: 1.25, below: { MSTR: T0, NVDA: T0 } }, [pos('NVDA', 1.5)], T0 + HOUR);
    expect(r).toEqual({ alerts: [], below: { MSTR: T0 }, changed: true });
  });

  it("holds a yield loop to the level's yield threshold, not the long one", () => {
    // A 5x syrupUSDG loop sits at 1.14 by design: under a long's 1.15, but well above a loop's 1.02.
    const sub = { threshold: 1.15 as const, below: {} };
    expect(checkSubscription(sub, [pos('syrupUSDG', 1.14), pos('MSTR', 1.14)], T0).alerts.map((p) => p.symbol)).toEqual(['MSTR']);
    const low = checkSubscription(sub, [pos('syrupUSDG', 1.015)], T0);
    expect(low.alerts.map((p) => p.symbol)).toEqual(['syrupUSDG']);
    expect(low.below).toEqual({ syrupUSDG: T0 });
  });
});

describe('per-kind thresholds', () => {
  it('maps each long level to its yield level, in order', () => {
    expect(THRESHOLDS.map(yieldThreshold)).toEqual(YIELD_THRESHOLDS);
    expect(YIELD_THRESHOLDS).toEqual([1.04, 1.02, 1.01]);
    expect(thresholdFor(1.25, 'syrupUSDG')).toBe(1.04);
    expect(thresholdFor(1.05, 'syrupUSDG')).toBe(1.01);
    expect(thresholdFor(1.15, 'spUSDG')).toBe(1.02);
    expect(thresholdFor(1.15, 'NVDA')).toBe(1.15);
    // Not a known level: left as is.
    expect(yieldThreshold(1.3)).toBe(1.3);
  });
});

describe('messages', () => {
  it('describes a position in one short line', () => {
    expect(describePosition(pos('MSTR', 1.04))).toBe('MSTR 4.1× long: health 1.04. 4% from liquidation.');
    expect(describePosition(pos('WETH', 1.01, { leverage: 6.25, distanceToLiquidation: 0.006 }))).toBe(
      'WETH 6.3× long: health 1.01. 0.6% from liquidation.',
    );
    expect(describePosition(pos('NVDA', 0.97, { distanceToLiquidation: -0.03 }))).toBe(
      'NVDA 4.1× long: health 0.97. Liquidatable now.',
    );
    expect(describePosition(pos('TSLA', Infinity, { leverage: 1, distanceToLiquidation: null }))).toBe('TSLA 1.0× long: no debt.');
  });

  it('calls a yield loop a loop, without a price-drop distance', () => {
    expect(describePosition(pos('syrupUSDG', 1.018, { leverage: 5, distanceToLiquidation: 0.018 }))).toBe('syrupUSDG 5.0× loop: health 1.02.');
    expect(describePosition(pos('syrupUSDG', 0.99, { leverage: 5, distanceToLiquidation: -0.01 }))).toBe(
      'syrupUSDG 5.0× loop: health 0.99. Liquidatable now.',
    );
  });

  it('links the portfolio after the alert lines', () => {
    expect(alertMessage([pos('MSTR', 1.04)])).toBe(
      'MSTR 4.1× long: health 1.04. 4% from liquidation.\nhttps://skate.mallard.workers.dev/portfolio',
    );
  });

  it('lists open positions least healthy first for /status', () => {
    expect(statusMessage(ADDRESS, 1.15, [pos('NVDA', 1.6, { leverage: 2, distanceToLiquidation: 0.38 }), pos('MSTR', 1.04)])).toBe(
      '0x48b8…9cF7, alerts below 1.15.\nMSTR 4.1× long: health 1.04. 4% from liquidation.\nNVDA 2.0× long: health 1.60. 38% from liquidation.',
    );
    expect(statusMessage(ADDRESS, 1.05, [])).toBe('0x48b8…9cF7, alerts below 1.05.\nNo open positions.');
    expect(statusMessage(ADDRESS, 1.15, [pos('syrupUSDG', 1.14, { leverage: 5, distanceToLiquidation: 0.126 })])).toBe(
      '0x48b8…9cF7, alerts below 1.15, loops below 1.02.\nsyrupUSDG 5.0× loop: health 1.14.',
    );
  });

  it('parses bot commands, including group-style /cmd@bot', () => {
    expect(parseCommand('/start abc_DEF-123')).toEqual({ command: 'start', arg: 'abc_DEF-123' });
    expect(parseCommand(' /Status@SkateAlertsBot ')).toEqual({ command: 'status', arg: '' });
    expect(parseCommand('hello')).toBeNull();
    expect(parseCommand(undefined)).toBeNull();
  });
});

describe('link tokens', () => {
  it('are 32 url-safe characters, valid in a t.me start parameter', () => {
    const t = newToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(newToken()).not.toBe(t);
  });

  it('can be used once', async () => {
    const kv = fakeKv(() => T0);
    const { token, expiresAt } = await createLink(asKv(kv), { address: ADDRESS, threshold: 1.15 }, T0);
    expect(expiresAt).toBe(T0 + 15 * 60_000);
    expect(await consumeLink(asKv(kv), token)).toEqual({ address: ADDRESS, threshold: 1.15 });
    expect(await consumeLink(asKv(kv), token)).toBeNull();
  });

  it('expire after 15 minutes', async () => {
    let now = T0;
    const kv = fakeKv(() => now);
    const { token } = await createLink(asKv(kv), { address: ADDRESS, threshold: 1.25 }, T0);
    now += 15 * 60_000;
    expect(await consumeLink(asKv(kv), token)).toBeNull();
  });

  it('reject malformed tokens without touching KV', async () => {
    const kv = fakeKv();
    expect(await consumeLink(asKv(kv), 'short')).toBeNull();
    expect(await consumeLink(asKv(kv), 'x'.repeat(31) + '!')).toBeNull();
    expect(kv.ops).toEqual([]);
  });
});

describe('subscriptions', () => {
  it('lists every subscription from key metadata, without per-key reads', async () => {
    const kv = fakeKv();
    const a: Subscription = { chatId: 1, address: ADDRESS, threshold: 1.15, below: { MSTR: T0 } };
    const b: Subscription = { chatId: -1001, address: ADDRESS, threshold: 1.05, below: {} };
    await putSubscription(asKv(kv), a);
    await putSubscription(asKv(kv), b);
    kv.ops.length = 0;
    expect(await listSubscriptions(asKv(kv))).toEqual(expect.arrayContaining([a, b]));
    expect(kv.ops).toEqual(['list sub:']);
  });

  it('rate-limits link requests per IP and window', async () => {
    const kv = fakeKv(() => T0);
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect(await overRateLimit(asKv(kv), '1.2.3.4', T0)).toBe(false);
    expect(await overRateLimit(asKv(kv), '1.2.3.4', T0)).toBe(true);
    expect(await overRateLimit(asKv(kv), '5.6.7.8', T0)).toBe(false);
    expect(await overRateLimit(asKv(kv), '1.2.3.4', T0 + 10 * 60_000)).toBe(false); // next window
  });
});

describe('webhook auth', () => {
  it('accepts only the exact secret', () => {
    expect(verifyWebhookSecret('s3cret-token', 's3cret-token')).toBe(true);
    expect(verifyWebhookSecret('s3cret-tokeN', 's3cret-token')).toBe(false);
    expect(verifyWebhookSecret('s3cret', 's3cret-token')).toBe(false);
    expect(verifyWebhookSecret('s3cret-token-and-more', 's3cret-token')).toBe(false);
    expect(verifyWebhookSecret(null, 's3cret-token')).toBe(false);
    expect(verifyWebhookSecret('', '')).toBe(false);
  });
});

describe('handleUpdate', () => {
  const update = (text: string | undefined, chatId = 42) => ({ update_id: 1, message: { chat: { id: chatId }, text } });
  const deps = (kv: FakeKv, readPositions: UpdateDeps['readPositions'] = async () => []): UpdateDeps => ({
    kv: asKv(kv),
    readPositions,
  });

  it('/start <token> links the chat to the wallet and threshold', async () => {
    const kv = fakeKv();
    const { token } = await createLink(asKv(kv), { address: ADDRESS, threshold: 1.15 }, T0);
    expect(await handleUpdate(update(`/start ${token}`), deps(kv))).toEqual({
      method: 'sendMessage',
      chat_id: 42,
      text: 'Alerts on for 0x48b8…9cF7 below health 1.15, Earn loops 1.02. /status to check, /stop to turn off.',
      link_preview_options: { is_disabled: true },
    });
    expect(await getSubscription(asKv(kv), 42)).toEqual({ chatId: 42, address: ADDRESS, threshold: 1.15, below: {} });
    // The token is spent.
    expect((await handleUpdate(update(`/start ${token}`, 7), deps(kv)))?.text).toBe(
      'That link has expired. Open Skate and turn on alerts again.',
    );
    expect(await getSubscription(asKv(kv), 7)).toBeNull();
  });

  it('/start without a token explains how to link', async () => {
    expect((await handleUpdate(update('/start'), deps(fakeKv())))?.text).toBe('Open Skate and turn on Telegram alerts to link a wallet.');
  });

  it('/stop unsubscribes', async () => {
    const kv = fakeKv();
    await putSubscription(asKv(kv), { chatId: 42, address: ADDRESS, threshold: 1.05, below: {} });
    expect((await handleUpdate(update('/stop'), deps(kv)))?.text).toBe('Alerts off.');
    expect(await getSubscription(asKv(kv), 42)).toBeNull();
  });

  it('/status reads the linked wallet', async () => {
    const kv = fakeKv();
    await putSubscription(asKv(kv), { chatId: 42, address: ADDRESS, threshold: 1.15, below: {} });
    const read = vi.fn(async () => [pos('MSTR', 1.04)]);
    expect((await handleUpdate(update('/status'), deps(kv, read)))?.text).toBe(
      '0x48b8…9cF7, alerts below 1.15.\nMSTR 4.1× long: health 1.04. 4% from liquidation.',
    );
    expect(read).toHaveBeenCalledWith(ADDRESS);

    const failing = async () => {
      throw new Error('rpc down');
    };
    expect((await handleUpdate(update('/status'), deps(kv, failing)))?.text).toBe(
      "Couldn't read positions right now. Try again in a minute.",
    );
    expect((await handleUpdate(update('/status', 9), deps(kv)))?.text).toBe('No wallet linked. Open Skate and turn on Telegram alerts.');
  });

  it('answers other text with help, and ignores updates without a message', async () => {
    expect((await handleUpdate(update('hi'), deps(fakeKv())))?.text).toBe('/status shows your positions. /stop turns alerts off.');
    expect(await handleUpdate(update(undefined), deps(fakeKv()))).toBeNull();
    expect(await handleUpdate({ update_id: 2 }, deps(fakeKv()))).toBeNull();
  });
});

describe('routes', () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  const SECRET = 'webhook-s3cret';
  const configured = (kv: FakeKv): Env => ({
    ALERTS: asKv(kv),
    TELEGRAM_BOT_TOKEN: '123:abc',
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    TELEGRAM_BOT_USERNAME: '@SkateAlertsBot',
  });
  const call = (env: Env, path: string, init: RequestInit = {}) =>
    worker.fetch!(new Request(`https://worker.test${path}`, init) as never, env, ctx);
  const post = (env: Env, path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(env, path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

  it('GET /v1/alerts/config reports whether Telegram alerts are set up', async () => {
    expect(await (await call({}, '/v1/alerts/config')).json()).toEqual({ telegram: false });
    expect(await (await call({ ...configured(fakeKv()), ALERTS: undefined }, '/v1/alerts/config')).json()).toEqual({ telegram: false });
    expect(await (await call(configured(fakeKv()), '/v1/alerts/config')).json()).toEqual({
      telegram: true,
      botUsername: 'SkateAlertsBot',
    });
  });

  it('allows POST in CORS preflights and only on the POST routes', async () => {
    const pre = await call({}, '/v1/alerts/telegram/link', { method: 'OPTIONS' });
    expect(pre.headers.get('access-control-allow-methods')).toContain('POST');
    expect((await call({}, '/v1/alerts/telegram/link')).status).toBe(405);
    expect((await call({}, '/v1/funding', { method: 'POST', body: '{}' })).status).toBe(405);
  });

  // A wallet that signs its link request, as the web does with personal_sign.
  const wallet = privateKeyToAccount(`0x${'42'.repeat(32)}`);
  const OTHER_WALLET = privateKeyToAccount(`0x${'43'.repeat(32)}`);
  const nowS = () => Math.floor(Date.now() / 1000);
  const signed = async (threshold: number, opts: { expires?: number; signer?: typeof wallet; address?: string } = {}) => {
    const expires = opts.expires ?? nowS() + 300;
    const signature = await (opts.signer ?? wallet).signMessage({ message: alertsLinkMessage(wallet.address, threshold, expires) });
    return { address: opts.address ?? wallet.address, threshold, expires, signature };
  };

  it('builds the exact message the wallet signs', () => {
    expect(alertsLinkMessage(ADDRESS, 1.05, 1_791_780_600)).toBe(
      `skate9 alerts
address: ${ADDRESS}
threshold: 1.05
expires: 1791780600`,
    );
    expect(LINK_SIGNATURE_MAX_S).toBe(600);
  });

  it('POST /v1/alerts/telegram/link returns a one-time t.me link', async () => {
    const kv = fakeKv();
    const env = configured(kv);
    const res = await post(env, '/v1/alerts/telegram/link', await signed(1.25, { address: wallet.address.toLowerCase() }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; expiresAt: number };
    const token = body.url.match(/^https:\/\/t\.me\/SkateAlertsBot\?start=([A-Za-z0-9_-]{32})$/)?.[1];
    expect(token).toBeDefined();
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    // Stored checksummed.
    expect(await consumeLink(asKv(kv), token!)).toEqual({ address: wallet.address, threshold: 1.25 });
  });

  it('POST /v1/alerts/telegram/link refuses a missing, wrong, expired or far-off signature', async () => {
    const kv = fakeKv();
    const env = configured(kv);
    const status = async (body: unknown) => (await post(env, '/v1/alerts/telegram/link', body)).status;
    // The audit's case: someone else's address with no signature.
    expect(await status({ address: ADDRESS, threshold: 1.05 })).toBe(400);
    const good = await signed(1.05);
    expect(await status({ ...good, signature: undefined })).toBe(400);
    expect(await status({ ...good, signature: 'nope' })).toBe(400);
    // Signed by another wallet, or over different terms.
    expect(await status(await signed(1.05, { signer: OTHER_WALLET }))).toBe(401);
    expect(await status({ ...good, threshold: 1.25 })).toBe(401);
    expect(await status({ ...good, expires: good.expires + 1 })).toBe(401);
    expect(await status({ ...good, address: ADDRESS })).toBe(401);
    // Expired, or expiring too far ahead.
    expect(await status(await signed(1.05, { expires: nowS() - 1 }))).toBe(401);
    expect(await status(await signed(1.05, { expires: nowS() + LINK_SIGNATURE_MAX_S + 3_600 }))).toBe(400);
    expect(await status({ ...good, expires: String(good.expires) })).toBe(400);
    // Nothing was linked.
    expect([...kv.store.keys()].filter((k) => k.startsWith('link:'))).toEqual([]);
    expect(await status(good)).toBe(200);
  });

  it('POST /v1/alerts/telegram/link validates input, rate-limits, and is off without config', async () => {
    const env = configured(fakeKv());
    const bad = async (body: unknown) => (await post(env, '/v1/alerts/telegram/link', body)).status;
    expect(await bad({ address: '0x123', threshold: 1.25 })).toBe(400);
    expect(await bad({ address: ADDRESS, threshold: 1.2 })).toBe(400);
    expect(await bad({ address: ADDRESS, threshold: '1.25' })).toBe(400);
    expect(await bad('nope')).toBe(400);
    // Bad checksum (mixed case) is rejected.
    expect(await bad({ address: '0x48B8dEC6329b6514a56BF98aC2188602D4709cF7', threshold: 1.25 })).toBe(400);

    const ip = { 'cf-connecting-ip': '9.9.9.9' };
    const body = await signed(1.05);
    for (let i = 0; i < LINK_RATE_LIMIT; i++) {
      expect((await post(env, '/v1/alerts/telegram/link', body, ip)).status).toBe(200);
    }
    const limited = await post(env, '/v1/alerts/telegram/link', body, ip);
    expect(limited.status).toBe(429);

    expect((await post({}, '/v1/alerts/telegram/link', body)).status).toBe(503);
  });

  it('POST /v1/alerts/telegram/webhook requires the secret token and replies in the response', async () => {
    const kv = fakeKv();
    const env = configured(kv);
    const { token } = await createLink(asKv(kv), { address: ADDRESS, threshold: 1.05 }, Date.now());
    const update = { update_id: 1, message: { chat: { id: 77 }, text: `/start ${token}` } };

    expect((await post(env, '/v1/alerts/telegram/webhook', update)).status).toBe(401);
    expect((await post(env, '/v1/alerts/telegram/webhook', update, { 'x-telegram-bot-api-secret-token': 'wrong' })).status).toBe(401);
    expect(await getSubscription(asKv(kv), 77)).toBeNull();

    const res = await post(env, '/v1/alerts/telegram/webhook', update, { 'x-telegram-bot-api-secret-token': SECRET });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ method: 'sendMessage', chat_id: 77 });
    expect(await getSubscription(asKv(kv), 77)).toMatchObject({ address: ADDRESS, threshold: 1.05 });

    expect((await post({}, '/v1/alerts/telegram/webhook', update, { 'x-telegram-bot-api-secret-token': SECRET })).status).toBe(404);
  });
});

describe('scheduled', () => {
  const run = async (cron: string) => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await worker.scheduled!({ cron, scheduledTime: T0, type: 'scheduled', noRetry: () => {} } as never, {}, ctx);
    await Promise.all(pending);
    return log.mock.calls.map((c) => String(c[0]));
  };

  it('runs the alerts on their own trigger, and the price keeper then the rate keeper on the other', async () => {
    const alertsLogs = await run(ALERTS_CRON);
    expect(alertsLogs).toEqual([expect.stringContaining('[alerts]')]);
    expect(alertsLogs[0]).toContain('skipped (alerts not configured)');
    expect(await run('* * * * *')).toEqual([expect.stringContaining('[keeper]'), expect.stringContaining('[rates]')]);
  });

  it('matches a cron trigger in wrangler.jsonc', () => {
    expect(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')).toContain(`"${ALERTS_CRON}"`);
  });
});
