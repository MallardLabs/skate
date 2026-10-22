import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const derived = vi.hoisted(() => ({ count: 0 }));
vi.mock('viem/accounts', async (importOriginal) => {
  const real = await importOriginal<typeof import('viem/accounts')>();
  return {
    ...real,
    privateKeyToAccount: (pk: `0x${string}`) => {
      derived.count++;
      return real.privateKeyToAccount(pk);
    },
  };
});

const { clearMemoryCache } = await import('../src/cache');
const { forgetKeeperRpcFailures } = await import('../src/keeper/chain');
const { keeperStatus } = await import('../src/keeper/status');

const RPC = 'https://rpc.invalid';
const env = (pk: string) => ({ KEEPER_PK: pk, RATE_TARGETS: '{"cbBTC":0.05}', TESTNET_RPC_URL: RPC, MAINNET_RPC_URL: RPC });

beforeEach(() => {
  clearMemoryCache();
  forgetKeeperRpcFailures();
  vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the status route and the keeper's key (A:H649, A:H644)", () => {
  it('derives the address once per isolate, not on every request', async () => {
    derived.count = 0;
    const pk = `0x${'21'.repeat(32)}`;
    await keeperStatus(env(pk));
    await keeperStatus(env(pk));
    expect(derived.count).toBe(1);
  });

  it("answers with a key it can't use, and never shows the key", async () => {
    const pk = `0x${'f'.repeat(64)}`;
    const status = await keeperStatus(env(pk));
    expect(status.rates.error).toBeDefined();
    expect(JSON.stringify(status)).not.toContain('f'.repeat(20));
    expect(JSON.stringify(status)).not.toMatch(/\d{40,}/);
  });
});

describe('status reads during an RPC outage (A:NV-04)', () => {
  it('asks the RPCs once, then answers from the remembered failure for a while', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      asked.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response('down', { status: 503, headers: { 'retry-after': '30' } });
    });
    const started = Date.now();
    await keeperStatus(env(`0x${'21'.repeat(32)}`));
    const first = asked.length;
    expect(Date.now() - started).toBeLessThan(3_000);
    await keeperStatus(env(`0x${'21'.repeat(32)}`));
    expect(asked.length).toBe(first);
  }, 10_000);
});
