import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as chain from '../src/keeper/chain';

const { testnetClient } = chain;
const signingClient = (env: Parameters<typeof testnetClient>[0]) => chain.signingClient(env);

const A = 'https://a.rpc.invalid';
const B = 'https://b.rpc.invalid';

/** Answers eth_blockNumber per URL: 'busy' is a 503 asking to wait 30 s, 'ok' answers. Counts requests per URL. */
function stubRpc(behaviour: Record<string, 'busy' | 'ok'>) {
  const asked: Record<string, number> = {};
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).replace(/\/$/, '');
    asked[url] = (asked[url] ?? 0) + 1;
    if (behaviour[url] !== 'ok') return new Response('busy', { status: 503, headers: { 'retry-after': '30' } });
    const body = JSON.parse(String(init?.body));
    const answer = (b: { id: number }) => ({ jsonrpc: '2.0', id: b.id, result: '0x10' });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { headers: { 'content-type': 'application/json' } });
  });
  return asked;
}

beforeEach(() => chain.forgetKeeperRpcFailures?.());
afterEach(() => vi.unstubAllGlobals());

describe('keeper transport (A:NV-02)', () => {
  it("doesn't wait out a Retry-After: one quick retry, then the next entry", async () => {
    const asked = stubRpc({ [A]: 'busy', [B]: 'ok' });
    const started = Date.now();
    expect(await testnetClient({ TESTNET_RPC_URL: `${A},${B}` }).getBlockNumber({ cacheTime: 0 })).toBe(16n);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(asked).toEqual({ [A]: 2, [B]: 1 });
  }, 5_000);

  it('asks an entry that just failed last, for the rest of the run', async () => {
    const asked = stubRpc({ [A]: 'busy', [B]: 'ok' });
    const client = testnetClient({ TESTNET_RPC_URL: `${A},${B}` });
    await client.getBlockNumber({ cacheTime: 0 });
    await client.getBlockNumber({ cacheTime: 0 });
    await testnetClient({ TESTNET_RPC_URL: `${A},${B}` }).getBlockNumber({ cacheTime: 0 });
    expect(asked).toEqual({ [A]: 2, [B]: 3 });
  }, 5_000);

  it('walks the list once: each entry at most twice a request, never nested', async () => {
    const asked = stubRpc({ [A]: 'busy', [B]: 'busy' });
    await expect(testnetClient({ TESTNET_RPC_URL: `${A},${B}` }).getBlockNumber({ cacheTime: 0 })).rejects.toThrow();
    expect(asked).toEqual({ [A]: 2, [B]: 2 });
  }, 5_000);
});

describe('signing RPC (A:F-13, A:H628, A:H633)', () => {
  it("reads from the first entry only, Robinhood's own, never a fallback", async () => {
    const asked = stubRpc({ [A]: 'busy', [B]: 'ok' });
    await expect(signingClient({ TESTNET_RPC_URL: `${A},${B}` }).getBlockNumber({ cacheTime: 0 })).rejects.toThrow();
    expect(asked[B]).toBeUndefined();
  }, 5_000);

  it('uses KEEPER_RPC_URL when set', async () => {
    const asked = stubRpc({ [A]: 'ok', [B]: 'ok' });
    expect(await signingClient({ TESTNET_RPC_URL: `${A}`, KEEPER_RPC_URL: B }).getBlockNumber({ cacheTime: 0 })).toBe(16n);
    expect(asked).toEqual({ [B]: 1 });
  });

  it('polls receipts every half second, not every four', () => {
    expect(signingClient({ TESTNET_RPC_URL: A }).pollingInterval).toBe(500);
  });
});
