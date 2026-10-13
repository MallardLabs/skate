import { encodeAbiParameters, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { DEFAULT_SYRUP_APY } from '../src/keeper/config';
import worker from '../src/index';
import { earlierRoundId, getYields, growthApy } from '../src/yields';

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

/** A mainnet RPC that answers latestRoundData() and getRoundData(id) for the rounds above. */
function mockMainnet() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const calls = Array.isArray(body) ? body : [body];
    const results = calls.map((c: { id: number; params: [{ data: Hex }] }) => {
      const data = c.params[0].data;
      let result: Hex = '0x';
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

  it('falls back to SYRUP_APY when the feed is unreachable, without caching the failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const y = await getYields(ENV);
    expect(y.assets.syrupUSDG).toMatchObject({ apy: DEFAULT_SYRUP_APY, source: 'fallback' });
    expect((await getYields({ ...ENV, SYRUP_APY: '0.045' })).assets.syrupUSDG!.apy).toBe(0.045);

    vi.restoreAllMocks();
    mockMainnet();
    expect((await getYields(ENV)).assets.syrupUSDG!.source).toBe('mainnet-feed-30d');
  });

  it('is served by the worker with a cache header', async () => {
    mockMainnet();
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const res = await worker.fetch!(new Request('https://w.example/v1/yields') as never, ENV, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const body = (await res.json()) as { assets: Record<string, { source: string }> };
    expect(body.assets.syrupUSDG!.source).toBe('mainnet-feed-30d');
  });
});
