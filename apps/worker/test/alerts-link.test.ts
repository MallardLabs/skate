import { encodeAbiParameters, serializeErc6492Signature } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINK_RATE_LIMIT, SIGNED_BODY_MAX_BYTES } from '../src/alerts/config';
import { alertsMessage, LINK_SIGNATURE_MAX_S, type AlertsNonceResponse } from '../src/alerts/message';
import { resetIsolateLimits } from '../src/alerts/limits';
import { VERIFY_GAS } from '../src/alerts/chain';
import { alertsFetch } from '../src/alerts/routes';
import { consumeLink } from '../src/alerts/store';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// POST /v1/alerts/telegram/link: a body capped before it is read, a rate limit before any signature check or KV use,
// a message bound to the app's domain, the chain and a server nonce, each signature good once, and contract wallets
// (ERC-1271, ERC-6492) checked on chain.

const DOMAIN = 'skate.mallard.workers.dev';
const wallet = privateKeyToAccount(`0x${'42'.repeat(32)}`);
const other = privateKeyToAccount(`0x${'43'.repeat(32)}`);
const SAFE = '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe' as const;
/** What an RPC answers for eth_chainId: Base Sepolia's for a Base URL, Robinhood Chain testnet's for any other. */
const chainIdAt = (input: unknown) => (/base/.test(String(input instanceof Request ? input.url : input)) ? '0x14a34' : '0xb626');

let kv: FakeKv;
let env: Env;
beforeEach(() => {
  kv = fakeKv();
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 'webhook-s3cret', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  resetIsolateLimits();
  // The chain, for a signature ecrecover doesn't match: these wallets have no code. Tests that need more re-mock it.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const c = JSON.parse(String(init?.body));
    const answer = (x: { id: number; method: string }) => ({ jsonrpc: '2.0', id: x.id, result: x.method === 'eth_chainId' ? chainIdAt(input) : '0x' });
    return Response.json(Array.isArray(c) ? c.map(answer) : answer(c));
  });
});
afterEach(() => vi.restoreAllMocks());

const call = async (path: string, init: RequestInit = {}) => (await alertsFetch(new Request(`https://worker.test${path}`, init), env))!;
/** As a browser posts it: Workers see its Content-Length. */
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => {
  const text = JSON.stringify(body);
  const length = String(new TextEncoder().encode(text).byteLength);
  return call(path, { method: 'POST', body: text, headers: { 'content-type': 'application/json', 'content-length': length, 'cf-connecting-ip': '1.1.1.1', ...headers } });
};

async function nonce(): Promise<AlertsNonceResponse> {
  const res = await call('/v1/alerts/telegram/nonce');
  expect(res.status).toBe(200);
  return (await res.json()) as AlertsNonceResponse;
}

async function signedLink(threshold = 1.15, opts: { signer?: typeof wallet; domain?: string; chainId?: number } = {}) {
  const n = await nonce();
  const domain = opts.domain ?? DOMAIN;
  const fields = { action: 'link' as const, domain, chainId: opts.chainId ?? n.chainId, address: wallet.address, threshold, nonce: n.nonce, expires: n.expires };
  const signature = await (opts.signer ?? wallet).signMessage({ message: alertsMessage(fields) });
  return { address: wallet.address, threshold, domain, nonce: n.nonce, expires: n.expires, signature };
}

const links = () => [...kv.store.keys()].filter((k) => k.startsWith('link:'));

describe('the signed message', () => {
  it('names the action, the app, the chain, the wallet, a server nonce and the expiry', () => {
    expect(
      alertsMessage({ action: 'link', domain: DOMAIN, chainId: 46630, address: wallet.address, threshold: 1.05, nonce: 'n0nce', expires: 1_791_780_600 }),
    ).toBe(`skate9 alerts
action: link
domain: ${DOMAIN}
chain: 46630
address: ${wallet.address}
threshold: 1.05
nonce: n0nce
expires: 1791780600`);
    expect(alertsMessage({ action: 'unlink', domain: DOMAIN, chainId: 46630, address: wallet.address, nonce: 'n', expires: 1 })).not.toContain('threshold');
  });

  it('GET /v1/alerts/telegram/nonce issues one without touching KV', async () => {
    const a = await nonce();
    const b = await nonce();
    expect(a.chainId).toBe(46630);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.expires).toBeGreaterThan(Date.now() / 1000 + LINK_SIGNATURE_MAX_S - 5);
    expect(kv.ops).toEqual([]);
  });
});

describe('POST /v1/alerts/telegram/link', () => {
  it('returns a one-time t.me link for a good signature', async () => {
    const res = await post('/v1/alerts/telegram/link', await signedLink(1.25));
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const token = url.match(/^https:\/\/t\.me\/SkateAlertsBot\?start=([A-Za-z0-9_-]{32})$/)?.[1];
    expect(await consumeLink(asKv(kv), token!)).toEqual({ address: wallet.address, threshold: 1.25, createdAt: expect.any(Number) });
  });

  it('takes each signature once', async () => {
    const body = await signedLink();
    expect((await post('/v1/alerts/telegram/link', body)).status).toBe(200);
    const again = await post('/v1/alerts/telegram/link', body, { 'cf-connecting-ip': '2.2.2.2' });
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual({ error: 'Signature already used. Sign again.' });
    expect(links()).toHaveLength(1);
  });

  it("refuses a nonce the server didn't issue, or one past its expiry", async () => {
    const body = await signedLink();
    const forged = { ...body, nonce: `${body.nonce.slice(0, -2)}xx` };
    expect((await post('/v1/alerts/telegram/link', forged)).status).toBe(401);
    expect((await post('/v1/alerts/telegram/link', { ...body, expires: body.expires + 60 })).status).toBe(401);
    vi.spyOn(Date, 'now').mockReturnValue((body.expires + 1) * 1000);
    const late = await post('/v1/alerts/telegram/link', body);
    expect(late.status).toBe(401);
    expect(await late.json()).toEqual({ error: 'Signature expired. Try again.' });
    expect(links()).toEqual([]);
  });

  it('takes a signature for Base Sepolia when the body names it, and no chain alerts don’t watch', async () => {
    const n = await nonce();
    expect(n.chainIds).toEqual([46630, 84532]);
    const fields = { action: 'link' as const, domain: DOMAIN, chainId: 84532, address: wallet.address, threshold: 1.15, nonce: n.nonce, expires: n.expires };
    const signature = await wallet.signMessage({ message: alertsMessage(fields) });
    const body = { address: wallet.address, threshold: 1.15, domain: DOMAIN, chainId: 84532, nonce: n.nonce, expires: n.expires, signature };
    expect((await post('/v1/alerts/telegram/link', body)).status).toBe(200);
    expect(links()).toHaveLength(1);
    // Signed for Base but posted without its chain: checked as 46630, so refused.
    const unnamed = await signedLink(1.15, { chainId: 84532 });
    expect((await post('/v1/alerts/telegram/link', unnamed)).status).toBe(401);
    // A chain alerts don't watch is refused before any signature check.
    const other = await signedLink(1.15, { chainId: 1 });
    expect((await post('/v1/alerts/telegram/link', { ...other, chainId: 1 })).status).toBe(400);
  });

  it('refuses another app, another chain, another wallet or other terms', async () => {
    expect((await post('/v1/alerts/telegram/link', await signedLink(1.15, { domain: 'evil.example' }))).status).toBe(400);
    const status = async (body: unknown) => (await post('/v1/alerts/telegram/link', body)).status;
    expect(await status(await signedLink(1.15, { chainId: 1 }))).toBe(401);
    expect(await status(await signedLink(1.15, { signer: other }))).toBe(401);
    expect(await status({ ...(await signedLink(1.15)), threshold: 1.25 })).toBe(401);
    const res = await post('/v1/alerts/telegram/link', await signedLink(1.15, { signer: other }));
    expect(await res.json()).toEqual({ error: 'Signature not accepted. Sign with the connected wallet.' });
    expect(links()).toEqual([]);
  });

  it('accepts a contract wallet whose ERC-1271 check passes on chain, and refuses one that fails', async () => {
    let valid = true;
    // The Safe has code, and the ERC-6492 validator's eth_call answers whether its isValidSignature passed.
    const rpc = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const c = JSON.parse(String(init?.body));
      const answer = (x: { id: number; method: string }) => ({
        jsonrpc: '2.0',
        id: x.id,
        result: x.method === 'eth_chainId' ? chainIdAt(input) : x.method === 'eth_getCode' ? '0x6080604052' : encodeAbiParameters([{ type: 'bool' }], [valid]),
      });
      return Response.json(Array.isArray(c) ? c.map(answer) : answer(c));
    });
    const n = await nonce();
    const fields = { action: 'link' as const, domain: DOMAIN, chainId: n.chainId, address: SAFE, threshold: 1.15, nonce: n.nonce, expires: n.expires };
    // Whatever the Safe's owners produced; only the contract can tell.
    const signature = await wallet.signMessage({ message: alertsMessage(fields) });
    const body = { address: SAFE, threshold: 1.15, domain: DOMAIN, nonce: n.nonce, expires: n.expires, signature };
    valid = false;
    expect((await post('/v1/alerts/telegram/link', body)).status).toBe(401);
    expect(rpc).toHaveBeenCalled();

    valid = true;
    const n2 = await nonce();
    const fields2 = { ...fields, nonce: n2.nonce, expires: n2.expires };
    const body2 = { ...body, nonce: n2.nonce, expires: n2.expires, signature: await wallet.signMessage({ message: alertsMessage(fields2) }) };
    expect((await post('/v1/alerts/telegram/link', body2)).status).toBe(200);
  });

  it('caps the gas of every signature check, as an ERC-6492 one runs code the signer chose (2026-10-29 lead)', async () => {
    const calls: { gas?: string }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const c = JSON.parse(String(init?.body));
      const answer = (x: { id: number; method: string; params: [{ gas?: string }] }) => {
        if (x.method === 'eth_chainId') return { jsonrpc: '2.0', id: x.id, result: chainIdAt(input) };
        if (x.method === 'eth_call') calls.push(x.params[0]);
        // The Safe has code; the wallet that isn't deployed yet has none.
        const code = String(x.params[0]).toLowerCase() === SAFE ? '0x6080604052' : '0x';
        return { jsonrpc: '2.0', id: x.id, result: x.method === 'eth_getCode' ? code : encodeAbiParameters([{ type: 'bool' }], [true]) };
      };
      return Response.json(Array.isArray(c) ? c.map(answer) : answer(c));
    });
    for (const address of [SAFE, other.address]) {
      const n = await nonce();
      const fields = { action: 'link' as const, domain: DOMAIN, chainId: n.chainId, address, threshold: 1.15, nonce: n.nonce, expires: n.expires };
      const signed = await wallet.signMessage({ message: alertsMessage(fields) });
      // For the undeployed one, ERC-6492: the factory call that would deploy it, which the check runs first.
      const signature = address === SAFE ? signed : serializeErc6492Signature({ address: SAFE, data: '0xdeadbeef', signature: signed });
      expect((await post('/v1/alerts/telegram/link', { address, threshold: 1.15, domain: DOMAIN, nonce: n.nonce, expires: n.expires, signature })).status).toBe(200);
    }
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) expect(BigInt(c.gas ?? 'NaN')).toBe(VERIFY_GAS);
  });

  it("answers 503 when a contract wallet's check can't reach the chain", async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const n = await nonce();
    const fields = { action: 'link' as const, domain: DOMAIN, chainId: n.chainId, address: SAFE, threshold: 1.15, nonce: n.nonce, expires: n.expires };
    const signature = await wallet.signMessage({ message: alertsMessage(fields) });
    const res = await post('/v1/alerts/telegram/link', { address: SAFE, threshold: 1.15, domain: DOMAIN, nonce: n.nonce, expires: n.expires, signature });
    expect(res.status).toBe(503);
  });

  it("asks the other RPCs when the chain's own one fails the wallet's check call, and answers 503 when none can (2026-10-29 final F-16)", async () => {
    const OWN = 'https://own.rpc.invalid';
    const OTHERS = ['https://other-1.rpc.invalid', 'https://other-2.rpc.invalid'];
    env = { ...env, TESTNET_RPC_URL: [OWN, ...OTHERS].join(',') };
    let down = new Set([OWN]);
    const asked: string[] = [];
    // The Safe is deployed on every RPC (getCode answers); its check's eth_call passes where the RPC answers it.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input).replace(/\/$/, '');
      const c = JSON.parse(String(init?.body));
      const calls = (Array.isArray(c) ? c : [c]) as { id: number; method: string }[];
      if (calls.some((x) => x.method === 'eth_call')) {
        asked.push(url);
        if (down.has(url)) return new Response('Service Unavailable', { status: 503 });
      }
      const answer = (x: { id: number; method: string }) => ({
        jsonrpc: '2.0',
        id: x.id,
        result: x.method === 'eth_getCode' ? '0x6080604052' : x.method === 'eth_chainId' ? '0xb626' : encodeAbiParameters([{ type: 'bool' }], [true]),
      });
      return Response.json(Array.isArray(c) ? c.map(answer) : answer(c));
    });
    const link = async () => {
      const n = await nonce();
      const fields = { action: 'link' as const, domain: DOMAIN, chainId: n.chainId, address: SAFE, threshold: 1.15, nonce: n.nonce, expires: n.expires };
      const signature = await wallet.signMessage({ message: alertsMessage(fields) });
      return post('/v1/alerts/telegram/link', { address: SAFE, threshold: 1.15, domain: DOMAIN, nonce: n.nonce, expires: n.expires, signature });
    };
    // The chain's own RPC refuses the call: the two others are asked, and both say yes.
    expect((await link()).status).toBe(200);
    expect(asked).toEqual(expect.arrayContaining([OWN, ...OTHERS]));
    // None can answer: try again later, not "not accepted".
    down = new Set([OWN, ...OTHERS]);
    const res = await link();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("Couldn't check the signature. Try again.");
  });
});

describe('signed requests: fields', () => {
  let ip = 0;
  /** Each from its own IP, clear of the rate limit. The status and error. */
  const send = async (body: unknown, path = '/v1/alerts/telegram/link') => {
    const res = await post(path, body, { 'cf-connecting-ip': `10.0.0.${++ip}` });
    return { status: res.status, error: ((await res.json()) as { error: string }).error };
  };
  const raw = async (text: string) => {
    const headers = { 'content-type': 'application/json', 'content-length': String(text.length), 'cf-connecting-ip': `10.0.1.${++ip}` };
    return (await call('/v1/alerts/telegram/link', { method: 'POST', body: text, headers })).status;
  };

  it('refuses a bad address, level or body with 400, before any KV use', async () => {
    const good = await signedLink();
    const badAddress = { status: 400, error: 'address must be a valid 0x address' };
    expect(await send({ ...good, address: '0x123' })).toEqual(badAddress);
    expect(await send({ ...good, address: '0x48B8dEC6329b6514a56BF98aC2188602D4709cF7' })).toEqual(badAddress); // bad checksum
    expect(await send({ ...good, address: undefined })).toEqual(badAddress);
    const badLevel = { status: 400, error: 'threshold must be one of 1.25, 1.15, 1.05' };
    expect(await send({ ...good, threshold: 1.2 })).toEqual(badLevel);
    expect(await send({ ...good, threshold: '1.25' })).toEqual(badLevel);
    expect(await send('nope')).toEqual(badAddress);
    expect(await raw('{"address":')).toBe(400);
    expect(await raw('null')).toBe(400);
    expect(kv.ops).toEqual([]);
  });

  it('refuses a bad expiry or signature with 400, before any KV use', async () => {
    const good = await signedLink();
    const badExpiry = { status: 400, error: 'expires must be a unix time in seconds' };
    expect(await send({ ...good, expires: String(good.expires) })).toEqual(badExpiry);
    expect(await send({ ...good, expires: good.expires + 0.5 })).toEqual(badExpiry);
    expect(await send({ ...good, expires: undefined })).toEqual(badExpiry);
    const badSignature = { status: 400, error: 'signature must be a 0x hex string' };
    expect(await send({ ...good, signature: undefined })).toEqual(badSignature);
    expect(await send({ ...good, signature: 'nope' })).toEqual(badSignature);
    expect(await send({ ...good, signature: 42 })).toEqual(badSignature);
    // A contract wallet's signature may run to 3 KB, no further.
    expect(await send({ ...good, signature: `0x${'11'.repeat(3 * 1024 + 1)}` })).toEqual(badSignature);
    expect((await send({ ...good, signature: `0x${'11'.repeat(3 * 1024)}` })).status).toBe(401);
    expect(kv.ops).toEqual([]);
  });

  it('refuses an expiry more than ten minutes and a minute of clock skew ahead with 400', async () => {
    const nowS = 1_791_780_000;
    vi.spyOn(Date, 'now').mockReturnValue(nowS * 1000);
    const good = await signedLink();
    expect(await send({ ...good, expires: nowS + LINK_SIGNATURE_MAX_S + 61 })).toEqual({ status: 400, error: 'expires must be at most 10 minutes ahead' });
    expect(await send({ ...good, expires: nowS + 3_600 })).toEqual({ status: 400, error: 'expires must be at most 10 minutes ahead' });
    // Just inside: on to the nonce, which wasn't issued for that expiry.
    expect(await send({ ...good, expires: nowS + LINK_SIGNATURE_MAX_S + 60 })).toEqual({ status: 401, error: 'Request not recognized. Sign again.' });
    expect(kv.ops).toEqual([]);
  });

  it('asks for a level on link and threshold, not on unlink', async () => {
    const { threshold: _, ...noLevel } = await signedLink();
    const badLevel = { status: 400, error: 'threshold must be one of 1.25, 1.15, 1.05' };
    expect(await send(noLevel, '/v1/alerts/telegram/link')).toEqual(badLevel);
    expect(await send(noLevel, '/v1/alerts/telegram/threshold')).toEqual(badLevel);
    // Past the level check: this body was signed for "link", so the unlink signature doesn't match.
    expect(await send(noLevel, '/v1/alerts/telegram/unlink')).toEqual({ status: 401, error: 'Signature not accepted. Sign with the connected wallet.' });
    expect(await send({ ...noLevel, address: '0x123' }, '/v1/alerts/telegram/unlink')).toEqual({ status: 400, error: 'address must be a valid 0x address' });
    expect(kv.ops).toEqual([]);
  });
});

describe('POST /v1/alerts/telegram/link: abuse', () => {
  it('refuses an oversized body from its Content-Length, before reading it', async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 64 * 1024;
        c.enqueue(new Uint8Array(64 * 1024));
        if (pulled >= 8 * 1024 * 1024) c.close();
      },
    });
    const res = await call('/v1/alerts/telegram/link', {
      method: 'POST',
      body: big,
      headers: { 'content-type': 'application/json', 'content-length': String(8 * 1024 * 1024) },
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(64 * 1024); // at most the stream's first buffered chunk
  });

  it('stops reading a body that runs past its cap, whatever its Content-Length says', async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 512;
        c.enqueue(new Uint8Array(512).fill(32));
        if (pulled >= 8 * 1024 * 1024) c.close();
      },
    });
    const res = await call('/v1/alerts/telegram/link', {
      method: 'POST',
      body: big,
      headers: { 'content-type': 'application/json', 'content-length': '100' },
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(SIGNED_BODY_MAX_BYTES + 512);
  });

  it('needs a Content-Length', async () => {
    const res = await call('/v1/alerts/telegram/link', {
      method: 'POST',
      body: new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{}')), c.close()) }),
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(411);
  });

  it('rate-limits per IP before checking signatures, without any KV use', async () => {
    const junk = { address: wallet.address, threshold: 1.15, domain: DOMAIN, nonce: (await nonce()).nonce, expires: Math.floor(Date.now() / 1000) + 300, signature: `0x${'11'.repeat(65)}` };
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect((await post('/v1/alerts/telegram/link', junk)).status).toBe(401);
    expect((await post('/v1/alerts/telegram/link', junk)).status).toBe(429);
    expect((await post('/v1/alerts/telegram/link', junk, { 'cf-connecting-ip': '9.9.9.9' })).status).toBe(401);
    expect(kv.ops).toEqual([]);
  });

  it("uses the Workers rate limiter when it's bound", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    env = { ...env, ALERTS_LIMITER: { limit } } as Env;
    expect((await post('/v1/alerts/telegram/link', await signedLink())).status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: 'link:1.1.1.1' });
    expect(kv.ops).toEqual([]);
  });

  it('writes KV twice per accepted link: its nonce and the link', async () => {
    env = { ...env, ALERTS_LIMITER: { limit: async () => ({ success: true }) } } as Env;
    expect((await post('/v1/alerts/telegram/link', await signedLink())).status).toBe(200);
    expect(kv.ops.filter((o) => o.startsWith('put'))).toHaveLength(2);
  });

  it('is off without config', async () => {
    const body = await signedLink();
    env = {};
    expect((await post('/v1/alerts/telegram/link', body)).status).toBe(503);
    expect((await call('/v1/alerts/telegram/nonce')).status).toBe(503);
  });
});
