import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// Many subscribed wallets: the run's chain reads stay within a few seconds, so the alerts never hold the keeper's lease
// into the next minute, and the wallets a run didn't reach are read first next run.

const chain = vi.hoisted(() => ({
  now: 0,
  /** How long the RPC takes per wallet read. */
  msPerWallet: 0,
  /** Wallets each readHealth call was given. */
  calls: [] as string[][],
  positions: new Map<string, PositionHealth[]>(),
}));
vi.mock('../src/alerts/chain', () => ({
  alertsChains: () => [{ chain: { id: 46630, kvPrefix: '' }, d: { chainId: 46630, markets: [] } }],
  alertsClient: () => ({}),
  readHealth: async (_client: unknown, _d: unknown, addresses: string[]) => {
    chain.calls.push([...addresses]);
    chain.now += addresses.length * chain.msPerWallet;
    return { byAddress: new Map(addresses.map((a) => [a, chain.positions.get(a.toLowerCase()) ?? healthy()])), errors: [] };
  },
  readOpenPositions: async () => ({ positions: [], incomplete: false }),
}));
const healthy = (): PositionHealth[] => [{ symbol: 'MSTR', open: true, healthFactor: 1.6, leverage: 2, distanceToLiquidation: 0.4 }];

const { runAlerts } = await import('../src/alerts/run');
const { getSubscription, putSubscription } = await import('../src/alerts/store');

const T0 = 1_791_780_000_000;
const WALLETS = 2_000;
const wallet = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}`;

let kv: FakeKv;
let env: Env;

beforeEach(async () => {
  chain.now = T0;
  chain.calls = [];
  chain.msPerWallet = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => chain.now);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
  kv = fakeKv(() => chain.now);
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  for (let i = 0; i < WALLETS; i++) await putSubscription(asKv(kv), { chatId: i + 1, address: wallet(i) as `0x${string}`, threshold: 1.15, below: {} });
});
afterEach(() => {
  vi.restoreAllMocks();
  chain.positions.clear();
});

describe('runAlerts with many subscribed wallets', () => {
  it('reads for a few seconds at most, then the next runs read the rest', async () => {
    chain.msPerWallet = 20; // 40 s for every wallet at once
    const read = new Set<string>();
    let runs = 0;
    while (read.size < WALLETS && runs < 20) {
      const startedAt = chain.now;
      chain.calls = [];
      await runAlerts(env, chain.now);
      const wallets = chain.calls.flat();
      expect(wallets.length).toBeLessThan(WALLETS);
      expect(chain.now - startedAt).toBeLessThanOrEqual(10_000);
      for (const w of wallets) read.add(w.toLowerCase());
      chain.now += 5 * 60_000;
      runs++;
    }
    expect(read.size).toBe(WALLETS);
    expect(runs).toBeLessThanOrEqual(10);
  });

  it("keeps the alert state of a wallet it didn't reach", async () => {
    chain.msPerWallet = 20;
    const last = wallet(WALLETS - 1);
    await putSubscription(asKv(kv), { chatId: WALLETS, address: last as `0x${string}`, threshold: 1.15, below: { MSTR: T0 - 1 } });
    await runAlerts(env, chain.now);
    expect(chain.calls.flat().map((w) => w.toLowerCase())).not.toContain(last);
    expect((await getSubscription(asKv(kv), WALLETS))?.below).toEqual({ MSTR: T0 - 1 });
  });
});
