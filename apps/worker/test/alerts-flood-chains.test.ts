import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// Each chain reads the subscribed wallets on its own budget and cursor: a chain whose RPCs hang holds back only its own
// readings, never the other chain's.

const chain = vi.hoisted(() => ({
  now: 0,
  /** Wallets each chain's readHealth calls were given, by chain id. */
  calls: new Map<number, string[]>(),
}));
const ROBINHOOD = 46630;
const BASE = 84532;
vi.mock('../src/alerts/chain', () => ({
  alertsChains: () => [
    { chain: { id: ROBINHOOD, kvPrefix: '' }, d: { chainId: ROBINHOOD, markets: [] } },
    { chain: { id: BASE, kvPrefix: '84532:' }, d: { chainId: BASE, markets: [] } },
  ],
  alertsClient: () => ({}),
  readHealth: async (_client: unknown, d: { chainId: number }, addresses: string[]) => {
    chain.calls.set(d.chainId, [...(chain.calls.get(d.chainId) ?? []), ...addresses]);
    if (d.chainId === BASE) {
      // Base Sepolia's RPCs hang: the read comes back after their 8 s timeout, with nothing.
      await new Promise((r) => setTimeout(r, 30));
      chain.now += 8_000;
      return { byAddress: new Map(), errors: ['chain 84532: timed out'] };
    }
    chain.now += addresses.length;
    return { byAddress: new Map(addresses.map((a) => [a, healthy()])), errors: [] };
  },
  readOpenPositions: async () => ({ positions: [], incomplete: false }),
}));
const healthy = (): PositionHealth[] => [{ symbol: 'MSTR', open: true, healthFactor: 1.6, leverage: 2, distanceToLiquidation: 0.4 }];

const { runAlerts } = await import('../src/alerts/run');
const { putSubscription } = await import('../src/alerts/store');

const T0 = 1_791_780_000_000;
const WALLETS = 500;
const wallet = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}`;

let kv: FakeKv;
let env: Env;

beforeEach(async () => {
  chain.now = T0;
  chain.calls = new Map();
  vi.spyOn(Date, 'now').mockImplementation(() => chain.now);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
  kv = fakeKv(() => chain.now);
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  for (let i = 0; i < WALLETS; i++) await putSubscription(asKv(kv), { chatId: i + 1, address: wallet(i) as `0x${string}`, threshold: 1.15, below: {} });
});
afterEach(() => vi.restoreAllMocks());

describe('runAlerts with one chain hanging', () => {
  it("still reads every wallet on the healthy chain, and the hung chain resumes where it stopped", async () => {
    await runAlerts(env, chain.now);
    expect(chain.calls.get(ROBINHOOD)).toHaveLength(WALLETS);
    expect(chain.calls.get(BASE)).toHaveLength(50);
    const state = JSON.parse(kv.store.get('run:v1')!.value) as { walletStarts: Record<string, string> };
    expect(state.walletStarts[BASE]!.toLowerCase()).toBe(wallet(50));
    expect(Object.keys(state.walletStarts)).toEqual([String(BASE)]);

    chain.calls = new Map();
    chain.now += 5 * 60_000;
    await runAlerts(env, chain.now);
    expect(chain.calls.get(ROBINHOOD)).toHaveLength(WALLETS);
    expect(chain.calls.get(BASE)![0]!.toLowerCase()).toBe(wallet(50));
  });

  it('resumes at the first wallet it left unread, though wallets read before it left meanwhile (2026-10-29 S-04)', async () => {
    await runAlerts(env, chain.now);
    expect(chain.calls.get(BASE)).toHaveLength(50);
    // Twenty of the wallets it read stop their alerts before the next run.
    for (let i = 0; i < 20; i++) await kv.delete(`sub:${i + 1}`);
    chain.calls = new Map();
    chain.now += 5 * 60_000;
    await runAlerts(env, chain.now);
    // The fifty after the first run's (the run sorts checksummed addresses, so not in numeric order).
    expect(new Set(chain.calls.get(BASE)!.map((a) => a.toLowerCase()))).toEqual(new Set(Array.from({ length: 50 }, (_, i) => wallet(50 + i))));
  });
});
