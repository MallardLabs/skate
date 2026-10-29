import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINK_RATE_LIMIT, LINK_STATUS_RATE_LIMIT } from '../src/alerts/config';
import { resetIsolateLimits, withinLimit } from '../src/alerts/limits';
import { alertsFetch } from '../src/alerts/routes';
import type { Env } from '../src/env';
import { asKv, fakeKv } from './fake-kv';

// The per-client limits on the alerts' public routes: one client is one IPv4 address or one IPv6 /64, a header that
// isn't an IP counts as one shared client, and a full isolate map can't hand a client that hit its limit a fresh one.

const DOMAIN = 'skate.mallard.workers.dev';
let env: Env;
beforeEach(() => {
  env = { ALERTS: asKv(fakeKv()), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 'webhook-s3cret', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  resetIsolateLimits();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const c = JSON.parse(String(init?.body));
    const answer = (x: { id: number }) => ({ jsonrpc: '2.0', id: x.id, result: '0x' });
    return Response.json(Array.isArray(c) ? c.map(answer) : answer(c));
  });
});
afterEach(() => vi.restoreAllMocks());

const call = async (path: string, init: RequestInit = {}) => (await alertsFetch(new Request(`https://worker.test${path}`, init), env))!;
/** A signed link request whose signature recovers to no one: refused with 401 once it is past the limit's check. */
const junk = (ip: string | null) => {
  const body = JSON.stringify({
    address: '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7',
    threshold: 1.15,
    domain: DOMAIN,
    nonce: 'x',
    expires: Math.floor(Date.now() / 1000) + 300,
    signature: `0x${'11'.repeat(65)}`,
  });
  const headers: Record<string, string> = { 'content-type': 'application/json', 'content-length': String(body.length) };
  if (ip !== null) headers['cf-connecting-ip'] = ip;
  return call('/v1/alerts/telegram/link', { method: 'POST', body, headers });
};

describe('who a limit counts', () => {
  it('counts an IPv6 /64 as one client', async () => {
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect((await junk(`2001:db8:1:2::${(i + 1).toString(16)}`)).status).toBe(401);
    expect((await junk('2001:db8:1:2:ffff:ffff:ffff:ffff')).status).toBe(429);
    expect((await junk('2001:0db8:0001:0002::abcd')).status).toBe(429); // the same /64, written out longer
    expect((await junk('2001:db8:1:3::1')).status).toBe(401); // the next /64
  });

  it('keys the Workers rate limiter the same way, and counts a header that is no IP as one client', async () => {
    const keys: string[] = [];
    env = { ...env, ALERTS_LIMITER: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) } } as Env;
    await junk('203.0.113.10');
    await junk('2001:DB8:1:2::7');
    await junk(null);
    await junk('');
    await junk(`${'9'.repeat(2000)}`);
    expect(keys).toEqual(['link:203.0.113.10', 'link:2001:db8:1:2::/64', 'link:unknown', 'link:unknown', 'link:unknown']);
  });
});

describe('the isolate counter', () => {
  it("doesn't reset a client at its limit when the map fills up", async () => {
    const t = 1_791_780_000_000;
    const opts = { limit: LINK_STATUS_RATE_LIMIT, isolateOnly: true };
    for (const key of ['status:a', 'status:b']) {
      for (let i = 0; i < LINK_STATUS_RATE_LIMIT; i++) expect(await withinLimit(env, key, t, opts)).toBe(true);
      expect(await withinLimit(env, key, t, opts)).toBe(false);
    }
    // Fill the map, from many clients, while the two keep trying.
    for (let i = 0; i < 30_000; i++) {
      expect(await withinLimit(env, `status:fill${i}`, t, opts)).toBe(true);
      if (i % 1000 === 0) {
        expect(await withinLimit(env, 'status:a', t, opts)).toBe(false);
        expect(await withinLimit(env, 'status:b', t, opts)).toBe(false);
      }
    }
    expect(await withinLimit(env, 'status:a', t, opts)).toBe(false);
    expect(await withinLimit(env, 'status:b', t, opts)).toBe(false);
  });
});
