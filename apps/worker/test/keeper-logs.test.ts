import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { runChunks } from '../src/chunks/run';
import type { Env } from '../src/env';
import { logError } from '../src/http';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { step } from '../src/keeper/schedule';

// viem puts an RPC's URL in its error messages, and a keyed provider's key sits in that URL's path or query. The logs
// get what went wrong, never the key (2026-10-29 final review, HW-3).

const KEY = 'FAKE-PROVIDER-KEY-0001';

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Everything logged, as the Workers runtime prints it: an Error as its stack and message, anything else as text. */
const printed = (calls: unknown[][]) => calls.flat().map((a) => (a instanceof Error ? `${a.stack}\n${a.message}` : String(a))).join('\n');

describe('logged errors carry no keyed RPC URL (2026-10-29 final HW-3)', () => {
  it("a crashed step logs what failed, without the signing RPC's key", async () => {
    vi.stubGlobal('fetch', async () => new Response('busy', { status: 503 }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = {
      KEEPER_PK: `0x${'11'.repeat(32)}`,
      KEEPER_RPC_URL: `https://keyed-rpc.example.invalid/v2/${KEY}`,
      TESTNET_RPC_URL: 'https://public-rpc.example.invalid',
    } as unknown as Env;
    await step('chunks', () => runChunks(env), Date.now() + 50_000);
    const out = printed(error.mock.calls);
    expect(out).toContain('[chunks] run crashed:');
    expect(out).toContain('HTTP request failed');
    expect(out).not.toContain(KEY);
  });

  it('logError keeps the name, status and details, and drops URLs and long hex', () => {
    const err = Object.assign(new Error(`HTTP request failed.\n\nStatus: 503\nURL: https://rpc.example/v2/${KEY}?k=${KEY}\nRequest body: {"data":"0x${'ab'.repeat(40)}"}`), { name: 'HttpRequestError' });
    const line = logError(err);
    expect(line).toContain('HttpRequestError: HTTP request failed.');
    expect(line).toContain('Status: 503');
    expect(line).not.toContain(KEY);
    expect(line).not.toContain('ab'.repeat(40));
    expect(logError('plain')).toBe('plain');
  });
});
