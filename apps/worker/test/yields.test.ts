import { encodeAbiParameters, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { DEFAULT_SPUSDG_APY, DEFAULT_SYRUP_APY } from '../src/keeper/config';
import worker from '../src/index';
import { earlierRoundId, getYields, growthApy, rayRateApy, YIELDS_FAIL_S } from '../src/yields';

// Chainlink syrupUSDG / USDG on Robinhood Chain mainnet: round 130 of phase 2, and 30 rounds earlier (2026-10-11).
const PHASE = 2n << 64n;
const LATEST = { id: PHASE | 130n, answer: 1_014_482_851_852_623_049n, updatedAt: 1_791_745_867n };
const MONTH_AGO = { id: PHASE | 100n, answer: 1_010_439_650_749_882_382n, updatedAt: 1_789_153_280n };

const ROUND = [
  { type: 'uint80' },
  { type: 'int256' },
  { type: 'uint256' },
  { type: 'uint256' },
  { type: 'uint80' },
] as const;
const encodeRound = (r: typeof LATEST) => encodeAbiParameters(ROUND, [r.id, r.answer, r.updatedAt, r.updatedAt, r.id]);

// Spark's spUSDG vault on Robinhood Chain mainnet, 2026-10-19: vsr (per second, ray) for 3.80% a year.
const VSR = 1_000_000_001_182_641_576_793_209_935n;
const BLOCK_TS = 1_792_444_168n;

/**
 * A mainnet RPC that answers latestRoundData() and getRoundData(id) for the rounds above, the spUSDG vault's vsr(),
 * and the latest block.
 */
function mockMainnet() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const calls = Array.isArray(body) ? body : [body];
    const results = calls.map((c: { id: number; method: string; params: [{ data: Hex }] }) => {
      if (c.method === 'eth_chainId') return { jsonrpc: '2.0', id: c.id, result: '0x1237' }; // Robinhood Chain, 4663
      if (c.method === 'eth_getBlockByNumber') {
        const block = { number: '0x1', hash: `0x${'ab'.repeat(32)}`, timestamp: `0x${BLOCK_TS.toString(16)}`, transactions: [] };
        return { jsonrpc: '2.0', id: c.id, result: block };
      }
      const data = c.params[0].data;
      let result: Hex = '0x';
      if (data.startsWith('0x1e7b14d3')) result = encodeAbiParameters([{ type: 'uint256' }], [VSR]); // vsr()
      if (data.startsWith('0xfeaf968c')) result = encodeRound(LATEST); // latestRoundData()
      if (data.startsWith('0x9a6fc8f5')) {
        const id = BigInt(`0x${data.slice(10)}`);
        if (id === MONTH_AGO.id) result = encodeRound(MONTH_AGO);
      }
      return { jsonrpc: '2.0', id: c.id, result };
    });
    return new Response(JSON.stringify(Array.isArray(body) ? results : results[0]), {
      headers: { 'content-type': 'application/json' },
    });
  });
}

const ENV = { MAINNET_RPC_URL: 'https://mainnet.example' };

describe('growthApy', () => {
  it('annualizes 30 days of exchange-rate growth, compounded', () => {
    // 1.010440 → 1.014483 over 30.0 days: 4.98%, the figure in docs/rates.md.
    expect(growthApy(LATEST, MONTH_AGO)).toBeCloseTo(0.0498, 4);
  });

  it('refuses spans under a week and non-positive answers', () => {
    expect(growthApy(LATEST, { ...LATEST, updatedAt: LATEST.updatedAt - 6n * 86_400n })).toBeNull();
    expect(growthApy(LATEST, { ...MONTH_AGO, answer: 0n })).toBeNull();
  });

  it('looks back within the same feed phase', () => {
    expect(earlierRoundId(LATEST.id, 30n)).toBe(MONTH_AGO.id);
    expect(earlierRoundId(PHASE | 12n, 30n)).toBe(PHASE | 1n);
  });
});

describe('rayRateApy', () => {
  it("compounds Spark's per-second rate over a year", () => {
    expect(rayRateApy(VSR)).toBeCloseTo(0.038, 6);
    expect(rayRateApy(10n ** 27n)).toBe(0);
    expect(rayRateApy(10n ** 27n - 1n)).toBeNull();
  });
});

describe('GET /v1/yields', () => {
  beforeEach(() => clearMemoryCache());
  afterEach(() => vi.restoreAllMocks());

  it("reports syrupUSDG's trailing 30-day yield from the mainnet feed", async () => {
    const fetchSpy = mockMainnet();
    const y = await getYields(ENV);
    expect(y.assets.syrupUSDG).toEqual({ apy: expect.closeTo(0.0498, 4), source: 'mainnet-feed-30d', asOf: 1_791_745_867 });
    // Cached: a second request doesn't touch the RPC.
    const calls = fetchSpy.mock.calls.length;
    await getYields(ENV);
    expect(fetchSpy.mock.calls.length).toBe(calls);
  });

  it("reports spUSDG's yield from Spark's savings rate on the mainnet vault", async () => {
    const fetchSpy = mockMainnet();
    const y = await getYields(ENV);
    expect(y.assets.spUSDG).toEqual({ apy: expect.closeTo(0.038, 6), source: 'mainnet-vault-rate', asOf: Number(BLOCK_TS) });
    const calls = fetchSpy.mock.calls.length;
    await getYields(ENV);
    expect(fetchSpy.mock.calls.length).toBe(calls);
  });

  it('falls back to SPUSDG_APY and SYRUP_APY when mainnet is unreachable, and asks again after a minute', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const down = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const y = await getYields(ENV);
    expect(y.assets.spUSDG).toMatchObject({ apy: DEFAULT_SPUSDG_APY, source: 'fallback' });
    expect(y.assets.syrupUSDG).toMatchObject({ apy: DEFAULT_SYRUP_APY, source: 'fallback' });
    // One attempt per read, no retries: each of the three reads tried once.
    expect(down.mock.calls.length).toBeLessThanOrEqual(3);
    const attempts = down.mock.calls.length;
    const env = { ...ENV, SPUSDG_APY: '0.041', SYRUP_APY: '0.045' };
    expect((await getYields(env)).assets).toMatchObject({ spUSDG: { apy: 0.041 }, syrupUSDG: { apy: 0.045 } });
    expect(down.mock.calls.length).toBe(attempts); // the failure is remembered

    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + YIELDS_FAIL_S * 1000);
    mockMainnet();
    const live = await getYields(ENV);
    expect(live.assets.spUSDG!.source).toBe('mainnet-vault-rate');
    expect(live.assets.syrupUSDG!.source).toBe('mainnet-feed-30d');
  });

  it('is served by the worker with a cache header', async () => {
    mockMainnet();
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const res = await worker.fetch!(new Request('https://w.example/v1/yields') as never, ENV, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const body = (await res.json()) as { assets: Record<string, { source: string }> };
    expect(body.assets.spUSDG!.source).toBe('mainnet-vault-rate');
    expect(body.assets.syrupUSDG!.source).toBe('mainnet-feed-30d');
  });
});
