// GET /v1/markets caches only figures the testnet contracts can give (lead #23 of the 2026-10-24 audit): a borrow rate
// past the IRM's ceiling, or a trade fee past the factory's cap, is an RPC's mistake, not a rate to headline.
import type { MarketSnapshot, SkateMarket } from '@skate/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';

const reads = vi.hoisted(() => ({ odd: {} as Record<string, Partial<MarketSnapshot>> }));
vi.mock('@skate/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@skate/sdk')>()),
  readMarketSnapshot: async (_client: unknown, _d: unknown, market: SkateMarket) =>
    ({ market, borrowRatePerSecond: RATE, borrowApy: 0.055, tradeFeeBps: 10, swapFeeBps: 5, ...reads.odd[market.symbol] }) as MarketSnapshot,
}));

const { getMarketRates } = await import('../src/markets');

/** About 5.5%/yr, per second and scaled 1e18. */
const RATE = 1_697_458_634n;
/** AdaptiveCurveIrm's highest borrow rate: 200% a year at target, four times that at 100% utilization. */
const IRM_MAX = (8n * 10n ** 18n) / 31_536_000n;

const ENV = { TESTNET_RPC_URL: 'https://testnet.example' };
const ctx = () => ({ waitUntil: () => {}, passThroughOnException: () => {} }) as unknown as ExecutionContext;

describe('GET /v1/markets bounds', () => {
  beforeEach(() => {
    clearMemoryCache();
    reads.odd = {};
  });
  afterEach(() => vi.restoreAllMocks());

  it("leaves out a market whose borrow rate is past the IRM's ceiling (an APY that overflows to null in JSON)", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.odd.NVDA = { borrowRatePerSecond: 10n ** 30n, borrowApy: Infinity };
    reads.odd.MSTR = { borrowRatePerSecond: IRM_MAX * 2n, borrowApy: Math.expm1(16) };
    const r = await getMarketRates(ENV, ctx());
    expect(r.markets.NVDA).toBeUndefined();
    expect(r.markets.MSTR).toBeUndefined();
    expect(r.markets.cbBTC).toMatchObject({ borrowRatePerSecond: String(RATE) });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[markets] NVDA'), expect.stringContaining('implausible'));
  });

  it('keeps a rate at the ceiling itself', async () => {
    reads.odd.NVDA = { borrowRatePerSecond: IRM_MAX, borrowApy: Math.expm1(8) };
    expect((await getMarketRates(ENV, ctx())).markets.NVDA).toMatchObject({ borrowRatePerSecond: String(IRM_MAX) });
  });

  it("leaves out a trade fee past the factory's MAX_FEE_BPS", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.odd.NVDA = { tradeFeeBps: 65_535 };
    const r = await getMarketRates(ENV, ctx());
    expect(r.markets.NVDA).toBeUndefined();
    expect(r.markets.cbBTC).toBeDefined();
  });
});
