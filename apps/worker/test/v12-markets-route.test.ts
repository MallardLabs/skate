// GET /v1/markets with v12's curated markets: each market's rate under its own key, so NVDA-galaxy's never overwrites
// NVDA's (they share the NVDA symbol).
import type { MarketSnapshot, SkateDeployment, SkateMarket } from '@skate/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';

vi.mock('@skate/sdk', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@skate/sdk')>();
  const d = sdk.deployments[46630]!;
  const nvda = d.markets.find((m) => m.symbol === 'NVDA')!;
  const curated: SkateDeployment = {
    ...d,
    markets: [
      ...d.markets,
      { ...nvda, key: 'NVDA-galaxy', curator: 'Galaxy', id: `0x${'9a'.repeat(32)}`, params: { ...nvda.params, lltv: 625n * 10n ** 15n } },
      { ...nvda, key: 'NVDA-thesis', curator: 'Thesis', id: `0x${'7e'.repeat(32)}`, params: { ...nvda.params, lltv: 385n * 10n ** 15n } },
    ],
  };
  // Each market's own rate: Galaxy's highest, Thesis's lowest.
  const rate = (m: SkateMarket) => (m.key === 'NVDA-galaxy' ? 3_000_000_000n : m.key === 'NVDA-thesis' ? 500_000_000n : 1_697_458_634n);
  return {
    ...sdk,
    getDeployment: (id: number) => (id === 46630 ? curated : sdk.getDeployment(id)),
    readMarketSnapshot: async (_c: unknown, _d: unknown, market: SkateMarket) =>
      ({ market, borrowRatePerSecond: rate(market), borrowApy: 0.05, tradeFeeBps: 10, swapFeeBps: 5 }) as MarketSnapshot,
  };
});

const { getMarketRates } = await import('../src/markets');
const ctx = () => ({ waitUntil: () => {}, passThroughOnException: () => {} }) as unknown as ExecutionContext;

describe('GET /v1/markets with markets that share a collateral', () => {
  beforeEach(() => clearMemoryCache());

  it("reports each under its key, with its own rate", async () => {
    const r = await getMarketRates({ TESTNET_RPC_URL: 'https://testnet.example' }, ctx());
    expect(r.markets.NVDA!.borrowRatePerSecond).toBe('1697458634');
    expect(r.markets['NVDA-galaxy']!.borrowRatePerSecond).toBe('3000000000');
    expect(r.markets['NVDA-thesis']!.borrowRatePerSecond).toBe('500000000');
  });
});
