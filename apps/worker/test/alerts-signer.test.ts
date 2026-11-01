import { encodeAbiParameters } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertsMessage, type AlertsNonceResponse } from '../src/alerts/message';
import { resetIsolateLimits } from '../src/alerts/limits';
import { alertsFetch } from '../src/alerts/routes';
import type { Env } from '../src/env';
import { forgetRpcFailures } from '../src/http';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// A contract wallet's signature is checked on the chain's own RPC (its first read URL), else by two other read RPCs
// that agree, so a single third-party fallback can't be the one that says a signature is good; and never on the
// keeper's private RPC, whose quota anyone could spend by asking for checks.

const DOMAIN = 'skate.mallard.workers.dev';
const owner = privateKeyToAccount(`0x${'42'.repeat(32)}`);
const SAFE = '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe' as const;

let kv: FakeKv;
let env: Env;
/** Hosts asked, in order, with the method. */
let asked: string[];
/** Hosts that answer 503 to everything. */
let down: Set<string>;
/** Hosts that say the signature is bad. */
let refuse: Set<string>;

beforeEach(() => {
  kv = fakeKv();
  env = {
    ALERTS: asKv(kv),
    TELEGRAM_BOT_TOKEN: '123:abc',
    TELEGRAM_WEBHOOK_SECRET: 'webhook-s3cret',
    TELEGRAM_BOT_USERNAME: 'SkateAlertsBot',
    TESTNET_RPC_URL: 'https://first.test,https://fallback.test',
    BASE_SEPOLIA_RPC_URL: 'https://base-first.test,https://base-a.test,https://base-b.test',
  };
  asked = [];
  down = new Set();
  refuse = new Set();
  resetIsolateLimits();
  forgetRpcFailures();
  // Every RPC answers that the Safe has code and that its signature is good.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const host = new URL(String(input instanceof Request ? input.url : input)).host;
    const c = JSON.parse(String(init?.body));
    for (const x of Array.isArray(c) ? c : [c]) asked.push(`${host} ${x.method}`);
    if (down.has(host)) return new Response('unavailable', { status: 503 });
    const answer = (x: { id: number; method: string }) => ({
      jsonrpc: '2.0',
      id: x.id,
      result:
        x.method === 'eth_chainId'
          ? (host.startsWith('base') ? '0x14a34' : '0xb626')
          : x.method === 'eth_getCode'
            ? '0x6080604052'
            : encodeAbiParameters([{ type: 'bool' }], [!refuse.has(host)]),
    });
    return Response.json(Array.isArray(c) ? c.map(answer) : answer(c));
  });
});
afterEach(() => vi.restoreAllMocks());

const call = async (path: string, init: RequestInit = {}) => (await alertsFetch(new Request(`https://worker.test${path}`, init), env))!;

async function linkAsSafe(chainId: number): Promise<number> {
  const n = (await (await call('/v1/alerts/telegram/nonce')).json()) as AlertsNonceResponse;
  const fields = { action: 'link' as const, domain: DOMAIN, chainId, address: SAFE, threshold: 1.15, nonce: n.nonce, expires: n.expires };
  const signature = await owner.signMessage({ message: alertsMessage(fields) });
  const body = JSON.stringify({ address: SAFE, threshold: 1.15, domain: DOMAIN, chainId, nonce: n.nonce, expires: n.expires, signature });
  const headers = { 'content-type': 'application/json', 'content-length': String(body.length), 'cf-connecting-ip': '1.1.1.1' };
  return (await call('/v1/alerts/telegram/link', { method: 'POST', body, headers })).status;
}

describe("a contract wallet's signature", () => {
  it('is checked on the first RPC of Robinhood Chain testnet', async () => {
    expect(await linkAsSafe(46630)).toBe(200);
    expect(asked.every((a) => a.startsWith('first.test '))).toBe(true);
  });

  it("isn't accepted from a lone fallback RPC when the first one is down", async () => {
    down.add('first.test');
    expect(await linkAsSafe(46630)).toBe(503);
    expect([...kv.store.keys()].filter((k) => k.startsWith('link:'))).toEqual([]);
  });

  it("never spends the keeper's private RPC (KEEPER_RPC_URL) on a check", async () => {
    env = { ...env, KEEPER_RPC_URL: 'https://keeper.test' };
    expect(await linkAsSafe(46630)).toBe(200);
    expect(asked.filter((a) => a.startsWith('keeper.test '))).toEqual([]);
  });

  it("on Base Sepolia, takes two fallbacks that agree when the first RPC is down, and refuses when they don't", async () => {
    expect(await linkAsSafe(84532)).toBe(200);
    expect(asked.every((a) => a.startsWith('base-first.test '))).toBe(true);
    down.add('base-first.test');
    expect(await linkAsSafe(84532)).toBe(200);
    refuse.add('base-b.test');
    expect(await linkAsSafe(84532)).toBe(503);
  });
});
