import { createPublicClient, http } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { venueFunding } from '../src/funding';
import { errorMessage, fetchJson, publicError } from '../src/http';
import { rateStatus } from '../src/rates/status';
import type { VenueAdapter } from '../src/venues/types';

// Errors that reach a public response must never carry an RPC URL (a provider key can sit in its path or query), a
// request body, or a key.
const KEYED = 'https://rpc.example.invalid/v2/FAKE-RPC-KEY-0001?dkey=FAKE-QUERY-KEY';

/** viem's error for an RPC that can't be reached: its message holds the URL and the request body. */
async function viemTransportError(): Promise<unknown> {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
  const client = createPublicClient({ chain: robinhoodTestnet, transport: http(KEYED, { retryCount: 0 }) });
  return client.getBlockNumber().catch((err: unknown) => err);
}

const leaks = (s: string) => /FAKE-|rpc\.example|https?:\/\/|eth_blockNumber|"jsonrpc"/.test(s);

beforeEach(() => clearMemoryCache());
afterEach(() => vi.restoreAllMocks());

describe('publicError', () => {
  it("keeps viem's headline and drops the URL and the request body", async () => {
    const err = await viemTransportError();
    expect(String((err as Error).message)).toContain('FAKE-RPC-KEY-0001'); // the raw message does leak
    expect(publicError(err)).toBe('HTTP request failed.');
    expect(errorMessage(err)).toBe('HTTP request failed.');
  });

  it('replaces URLs on the first line and cuts the rest', () => {
    const err = new Error(`upstream ${KEYED} refused\nRequest body: {"method":"eth_call"}`);
    expect(publicError(err)).toBe('upstream <rpc> refused');
    expect(leaks(errorMessage(err))).toBe(false);
  });

  it('never prints a key, in hex or in decimal', () => {
    // noble-curves prints an out-of-range private key in decimal.
    const pk = 2n ** 256n - 1n;
    expect(publicError(new Error(`expected valid private key: 1 <= n < N, got ${pk}`))).toBe(
      'expected valid private key: 1 <= n < N, got <redacted>',
    );
    expect(publicError(new Error(`bad key 0x${'ab'.repeat(32)}`))).toBe('bad key <redacted>');
    // Addresses stay: they're public and useful.
    expect(publicError(new Error('no code at 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7'))).toContain('0x48b8dEC6');
  });

  it('handles non-errors', () => {
    expect(publicError('plain')).toBe('plain');
    expect(publicError(undefined)).toBe('undefined');
    expect(publicError({ shortMessage: 'short', message: 'long\nmore' })).toBe('short');
  });
});

describe('fetchJson errors', () => {
  it("name the host and status, without the upstream's body", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>blocked by geo <script>x</script></html>', { status: 403 }));
    await expect(fetchJson('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=NVDAUSDT')).rejects.toThrow(/^fapi\.binance\.com HTTP 403$/);
  });

  it('say a host is unreachable without echoing the URL', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError(`fetch failed for ${KEYED}`));
    const err = (await fetchJson(KEYED).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('rpc.example.invalid unreachable: fetch failed for <rpc>');
  });
});

describe('responses', () => {
  it("/v1/funding's venue error carries no upstream body", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"cloudflare":"block","secret":"FAKE-BODY"}', { status: 403 }));
    const adapter: VenueAdapter = {
      venue: 'bitget',
      defaultIntervalHours: 8,
      marketUrl: () => 'https://example.test',
      fetchCurrent: () => fetchJson('https://api.bitget.com/api/v2/mix/market/current-fund-rate'),
      fetchHistory: () => fetchJson('https://api.bitget.com/api/v2/mix/market/history-fund-rate'),
    };
    const v = await venueFunding(adapter, 'NVDA', { symbol: 'NVDAUSDT' });
    expect(v.error).toBe('api.bitget.com HTTP 403');
    expect(JSON.stringify(v)).not.toContain('FAKE-BODY');
  });

  it("/v1/keeper/status's rates.error carries no RPC URL or key", async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const status = await rateStatus({ TESTNET_RPC_URL: KEYED, RATE_TARGETS: '{"NVDA":0.063}' });
    expect(status.error).toBeDefined();
    expect(leaks(JSON.stringify(status))).toBe(false);
  });
});
