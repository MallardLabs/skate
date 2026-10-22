import { createPublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { publicTransport } from '../src/http';
import { getMarketRates } from '../src/markets';

// Public GET routes read the chain on a page view. During an RPC outage they must not multiply requests: no retries
// inside each URL or across the list, failures remembered for a few seconds, and an entry that just failed tried last.

const A = 'https://a.rpc.example';
const B = 'https://b.rpc.example';

interface Sent {
  url: string;
  body: string;
}
let sent: Sent[];

/** Every RPC answers 503, or `ok` URLs answer eth_blockNumber. */
function rpc(ok: string[] = []) {
  sent = [];
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input)).origin;
    const body = String(init?.body);
    sent.push({ url, body });
    if (!ok.includes(url)) return new Response('unavailable', { status: 503 });
    const calls = JSON.parse(body);
    const answer = (c: { id: number }) => ({ jsonrpc: '2.0', id: c.id, result: '0x10' });
    return Response.json(Array.isArray(calls) ? calls.map(answer) : answer(calls));
  });
}

const ctx = () => ({ waitUntil: () => {}, passThroughOnException: () => {} }) as unknown as ExecutionContext;

beforeEach(() => clearMemoryCache());
afterEach(() => vi.restoreAllMocks());

describe('GET /v1/markets during an RPC outage', () => {
  it('sends each request once per RPC entry, then answers from the remembered failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    rpc();
    const env = { TESTNET_RPC_URL: `${A},${B}` };
    await expect(getMarketRates(env, ctx())).rejects.toThrow('no testnet market could be read');
    expect(sent.length).toBeGreaterThan(0);
    // No retries: no URL ever got the same request twice.
    const seen = new Set<string>();
    for (const s of sent) {
      const key = `${s.url} ${s.body}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
    // A burst of page views in the next seconds costs nothing upstream.
    const before = sent.length;
    for (let i = 0; i < 10; i++) await expect(getMarketRates(env, ctx())).rejects.toThrow();
    expect(sent.length).toBe(before);
  });
});

describe('publicTransport', () => {
  it('tries an entry that just failed last', async () => {
    rpc([B]);
    const client = () => createPublicClient({ chain: robinhoodTestnet, transport: publicTransport(`${A},${B}`) });
    expect(await client().getBlockNumber()).toBe(16n);
    expect(sent.map((s) => s.url)).toEqual([A, B]);
    sent.length = 0;
    expect(await client().getBlockNumber({ cacheTime: 0 })).toBe(16n);
    expect(sent.map((s) => s.url)).toEqual([B]);
  });

  it('does not count a revert against the entry', async () => {
    sent = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      sent.push({ url: new URL(String(input)).origin, body: String(init?.body) });
      const c = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: '2.0', id: c.id, error: { code: 3, message: 'execution reverted', data: '0x' } });
    });
    const client = () => createPublicClient({ chain: robinhoodTestnet, transport: publicTransport(`${A},${B}`) });
    const call = { to: '0x0000000000000000000000000000000000000001', data: '0x' } as const;
    await expect(client().call(call)).rejects.toThrow();
    await expect(client().call(call)).rejects.toThrow();
    expect(sent.map((s) => s.url)).toEqual([A, A]);
  });
});
