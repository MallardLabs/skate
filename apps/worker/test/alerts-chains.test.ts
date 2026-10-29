import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionHealth } from '../src/alerts/rules';
import { checkSubscription } from '../src/alerts/rules';
import { getSubscription, putSubscription } from '../src/alerts/store';
import type { Env } from '../src/env';
import { asKv, fakeKv, type FakeKv } from './fake-kv';

// Alerts watch a subscription's wallet on every chain: Robinhood Chain testnet and the Base Sepolia mirror. Each chain
// is read on its own, and a Base reading keeps its alert state under a key that names the chain.
const health = vi.hoisted(() => ({ byChain: new Map<number, Map<string, PositionHealth[]>>(), failing: new Set<number>() }));
vi.mock('../src/alerts/chain', () => ({
  alertsChains: () => [
    { chain: { id: 46630, kvPrefix: '' }, d: { chainId: 46630, markets: [] } },
    { chain: { id: 84532, kvPrefix: '84532:' }, d: { chainId: 84532, markets: [] } },
  ],
  alertsClient: () => ({}),
  readHealth: async (_client: unknown, _d: unknown, addresses: string[], chain: { id: number }) => {
    if (health.failing.has(chain.id)) throw new Error('rpc down');
    const positions = health.byChain.get(chain.id) ?? new Map();
    return { byAddress: new Map(addresses.map((a) => [a, positions.get(a) ?? []])), errors: [] };
  },
  readOpenPositions: async () => ({ positions: [], incomplete: false }),
}));

const { runAlerts } = await import('../src/alerts/run');

const ADDRESS = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7';
const T0 = 1_791_780_000_000;
const pos = (symbol: string, healthFactor: number, key?: string): PositionHealth => ({
  symbol,
  open: true,
  healthFactor,
  leverage: 2,
  distanceToLiquidation: 0.05,
  ...(key && { key }),
});

let kv: FakeKv;
let env: Env;
let sent: string[];

beforeEach(async () => {
  kv = fakeKv();
  env = { ALERTS: asKv(kv), TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_BOT_USERNAME: 'SkateAlertsBot' };
  sent = [];
  health.byChain.clear();
  health.failing.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
    return Response.json({ ok: true, result: {} });
  });
  await putSubscription(asKv(kv), { address: ADDRESS, threshold: 1.15, chatId: 7, below: {} }, T0);
});
afterEach(() => vi.restoreAllMocks());

describe('alerts on both chains', () => {
  it("alerts on a Base position, keeping its state under the chain's key", async () => {
    health.byChain.set(84532, new Map([[ADDRESS, [pos('NVDAc', 1.08, '84532:NVDAc')]]]));
    health.byChain.set(46630, new Map([[ADDRESS, [pos('NVDA', 1.6)]]]));
    const s = await runAlerts(env, T0);
    expect(s.alerted).toBe(1);
    expect(sent[0]).toContain('NVDAc');
    expect((await getSubscription(asKv(kv), 7))!.below).toEqual({ '84532:NVDAc': T0 });
  });

  it("keeps a chain's state when that chain can't be read", async () => {
    await putSubscription(asKv(kv), { address: ADDRESS, threshold: 1.15, chatId: 7, below: { '84532:NVDAc': T0 - 1000 } }, T0);
    health.failing.add(84532);
    health.byChain.set(46630, new Map([[ADDRESS, [pos('NVDA', 1.6)]]]));
    const s = await runAlerts(env, T0);
    expect(s.errors.some((e) => e.includes('84532'))).toBe(true);
    expect((await getSubscription(asKv(kv), 7))!.below).toEqual({ '84532:NVDAc': T0 - 1000 });
  });
});

describe('checkSubscription keys', () => {
  it('uses a reading’s key when it has one, the symbol otherwise', () => {
    const r = checkSubscription({ threshold: 1.15, below: {} }, [pos('NVDA', 1.1), pos('NVDAc', 1.1, '84532:NVDAc')], T0);
    expect(r.below).toEqual({ NVDA: T0, '84532:NVDAc': T0 });
  });
});
