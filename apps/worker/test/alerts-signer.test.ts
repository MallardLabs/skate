import { encodeAbiParameters } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertsMessage, type AlertsNonceResponse } from '../src/alerts/message';
import { resetIsolateLimits } from '../src/alerts/limits';
import { alertsFetch } from '../src/alerts/routes';
import type { Env } from '../src/env';
import { forgetRpcFailures } from '../src/http';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// A contract wallet's signature is checked on the chain's signing RPC alone, the one the keeper signs from, so a
// third-party fallback can't be the one that says a signature is good.

const DOMAIN = 'skate.mallard.workers.dev';
const owner = privateKeyToAccount(`0x${'42'.repeat(32)}`);
const SAFE = '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe' as const;

let kv: FakeKv;
let env: Env;
/** Hosts asked, in order, with the method. */
let asked: string[];
/** Hosts that answer 503 to everything. */
let down: Set<string>;

beforeEach(() => {
  kv = fakeKv();
  env = {
    ALERTS: asKv(kv),
    TELEGRAM_BOT_TOKEN: '123:abc',
    TELEGRAM_WEBHOOK_SECRET: 'webhook-s3cret',
    TELEGRAM_BOT_USERNAME: 'SkateAlertsBot',
    TESTNET_RPC_URL: 'https://first.test,https://fallback.test',
    BASE_SEPOLIA_RPC_URL: 'https://base-first.test,https://base-fallback.test',
  };
  asked = [];
  down = new Set();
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
      result: x.method === 'eth_getCode' ? '0x6080604052' : encodeAbiParameters([{ type: 'bool' }], [true]),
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
  it('is checked on the first-party RPC of Robinhood Chain testnet', async () => {
    expect(await linkAsSafe(46630)).toBe(200);
    expect(asked.every((a) => a.startsWith('first.test '))).toBe(true);
  });

  it("isn't accepted from a fallback RPC when the first-party one is down", async () => {
    down.add('first.test');
    expect(await linkAsSafe(46630)).toBe(503);
    expect(asked.filter((a) => a.startsWith('fallback.test '))).toEqual([]);
    expect([...kv.store.keys()].filter((k) => k.startsWith('link:'))).toEqual([]);
  });

  it('is checked with KEEPER_RPC_URL when one is set, as the keeper signs', async () => {
    env = { ...env, KEEPER_RPC_URL: 'https://keeper.test' };
    expect(await linkAsSafe(46630)).toBe(200);
    expect(asked.every((a) => a.startsWith('keeper.test '))).toBe(true);
  });

  it("is checked on Base Sepolia's first RPC alone, so naming that chain buys no weaker check", async () => {
    expect(await linkAsSafe(84532)).toBe(200);
    expect(asked.every((a) => a.startsWith('base-first.test '))).toBe(true);
    down.add('base-first.test');
    expect(await linkAsSafe(84532)).toBe(503);
    expect(asked.filter((a) => a.startsWith('base-fallback.test '))).toEqual([]);
  });
});
