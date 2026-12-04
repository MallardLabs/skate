// Account v12 adds markets that share a collateral: NVDA-galaxy and NVDA-thesis beside NVDA, on NVDA's token, oracle,
// feed and pool. Everything the worker keeps per market is keyed by the market's key, while what belongs to the
// collateral (its feed, its oracle price) is still one thing, written once.
import { marketKey, predictAccount, type SkateDeployment } from '@skate/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readHealth } from '../src/alerts/chain';
import { clearMemoryCache } from '../src/cache';
import { runChunks } from '../src/chunks/run';
import { forgetKeeperRpcFailures, signingClient } from '../src/keeper/chain';
import { MAINNET_FEEDS } from '../src/keeper/config';
import { runKeeper } from '../src/keeper/run';
import { readRates } from '../src/rates/chain';
import { targetFor } from '../src/rates/config';
import { runRates } from '../src/rates/run';
import { runTrims } from '../src/trims/run';
import { followedVaults } from '../src/vaults/run';
import { asKv, fakeKv } from './fake-kv';
import {
  acct,
  addAccount,
  addOrder,
  allowTrims,
  curatedDeployment,
  fakeFetch,
  fakeState,
  GALAXY_ID,
  KEEPER,
  KEEPER_PK,
  MAINNET,
  MAINNET_2,
  marketOf,
  PRIMARY,
  sends,
  setPosition,
  type FakeState,
} from './keeper-fake-chain';

const lc = (a: string) => a.toLowerCase();
const A = acct(0xa1);
const WAD = 10n ** 18n;

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The fake chain on the curated deployment, its clock at the worker's (the chunk keeper's sequencer gate needs it). */
function curated(): FakeState {
  const s = fakeState(curatedDeployment());
  s.now = BigInt(Math.floor(Date.now() / 1000));
  return s;
}

describe('the curated deployment', () => {
  it('has three markets on NVDA, one feed between them, told apart by key', () => {
    const d = curatedDeployment();
    const nvda = d.markets.filter((m) => m.symbol === 'NVDA');
    expect(nvda.map(marketKey)).toEqual(['NVDA', 'NVDA-galaxy', 'NVDA-thesis']);
    expect(new Set(nvda.map((m) => m.collateral.feed)).size).toBe(1);
    // Galaxy's market was renewed on 2026-12-04 with its own oracle contract on the same feed (RenewMarket).
    expect(new Set(nvda.map((m) => m.params.oracle)).size).toBe(2);
  });
});

describe('rate targets by key', () => {
  it("never take NVDA's target for the curated markets on NVDA", async () => {
    expect(targetFor({ NVDA: 0.063 }, 'NVDA')).toBe(0.063);
    expect(targetFor({ NVDA: 0.063 }, 'nvda')).toBe(0.063);
    expect(targetFor({ NVDA: 0.063 }, 'NVDA-galaxy')).toBeNull();
    expect(targetFor({ 'NVDA-galaxy': 0.05 }, 'NVDA-galaxy')).toBe(0.05);

    const s = curated();
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const snap = await readRates(signingClient({ TESTNET_RPC_URL: PRIMARY }), s.d, { NVDA: 0.063 }, KEEPER);
    const byKey = Object.fromEntries(snap.markets.map((m) => [m.key, m.targetApy]));
    expect(byKey).toMatchObject({ NVDA: 0.063, 'NVDA-galaxy': null, 'NVDA-thesis': null });
  });

  it('moves only the targeted market, never another on its collateral', async () => {
    const s = curated();
    // The keeper can borrow on every NVDA market; only NVDA (77%) is targeted, far above its rate now.
    for (const key of ['NVDA', 'NVDA-galaxy', 'NVDA-thesis']) s.positions.set(`${lc(marketOf(s, key).id)}:${lc(KEEPER)}`, [0n, 0n, 10n ** 30n]);
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const summary = await runRates({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, RATE_TARGETS: '{"NVDA":0.2}' }, { deployment: s.d });
    expect(summary.moves.map((m) => m.market)).toEqual(['NVDA']);
    const borrows = sends(s).filter((t) => t.fn === 'borrow');
    expect(borrows).toHaveLength(1);
    expect((borrows[0]!.args[0] as { lltv: bigint }).lltv).toBe(77n * WAD / 100n);
  });
});

describe('the price keeper', () => {
  it('writes the NVDA feed the three markets share once a round', async () => {
    const s = curated();
    const FEED = s.d.markets.find((m) => m.symbol === 'NVDA')!.collateral.feed;
    s.rounds.set(lc(MAINNET_FEEDS.NVDA!), { answer: 181n * 10n ** 8n, updatedAt: s.now - 60n });
    s.rounds.set(lc(FEED), { answer: 180n * 10n ** 8n, updatedAt: s.now - 3_600n });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {} }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Number(s.now) * 1000);
    await runKeeper({
      KEEPER_PK,
      TESTNET_RPC_URL: PRIMARY,
      MAINNET_RPC_URL: `${MAINNET},${MAINNET_2}`,
      FEED_NVDA: FEED,
      FEED_MSTR: '',
      FEED_CBBTC: '',
      FEED_SYRUPUSDG: '',
      FEED_USDG: '',
    });
    const writes = sends(s).filter((t) => t.fn === 'setAnswer');
    expect(writes).toEqual([{ to: lc(FEED), fn: 'setAnswer', args: [181n * 10n ** 8n, s.now - 60n] }]);
  });
});

describe('the vault keeper', () => {
  it('follows each testnet vault once, however many markets take it', () => {
    const d = curatedDeployment();
    const sp = d.markets.find((m) => m.symbol === 'spUSDG')!;
    const twice = { ...d, markets: [...d.markets, { ...sp, key: 'spUSDG-other', id: `0x${'5b'.repeat(32)}` as const }] } as SkateDeployment;
    expect(followedVaults(twice)).toEqual(followedVaults(d));
  });
});

describe('v12 accounts', () => {
  it('get their chunks filled on a curated market, by that market', async () => {
    const s = curated();
    addAccount(s, A);
    expect(s.accountVersion.get(lc(A))).toBe(12);
    setPosition(s, 'NVDA-galaxy', A, 100n * WAD, 3_000n);
    addOrder(s, A, 'NVDA-galaxy', { maxLtv: 5n * 10n ** 17n });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const actions = await runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(actions).toEqual([expect.objectContaining({ symbol: 'NVDA-galaxy', action: 'filled' })]);
    const [fill] = sends(s).filter((t) => t.fn === 'fillChunk');
    expect(fill!.to).toBe(lc(A));
    expect(fill!.args[0]).toBe(GALAXY_ID);
  });

  it('end an order on a delisted curated market, leaving the other NVDA markets alone', async () => {
    const s = curated();
    addAccount(s, A);
    setPosition(s, 'NVDA-galaxy', A, 100n * WAD, 3_000n);
    addOrder(s, A, 'NVDA-galaxy', { maxLtv: 5n * 10n ** 17n });
    s.checkOpenError['NVDA-galaxy'] = 'MarketNotListed';
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const actions = await runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(actions).toEqual([expect.objectContaining({ symbol: 'NVDA-galaxy', action: 'expired' })]);
  });

  it('are trimmed on a curated market, each market against its own line', async () => {
    const s = curated();
    const TRIMMER = '0x00000000000000000000000000000000000e0612' as const;
    s.d = { ...s.d, markets: s.d.markets.map((m) => (m.key === 'NVDA-galaxy' ? { ...m, preLiquidation: TRIMMER } : m)) };
    addAccount(s, A);
    // 60.5% LTV: inside Galaxy's band (trims from 59.5% at a 62.5% LLTV), far from NVDA's (77%).
    setPosition(s, 'NVDA-galaxy', A, 100n * WAD, 6_050n);
    setPosition(s, 'NVDA', A, 100n * WAD, 6_050n);
    allowTrims(s, 'NVDA-galaxy', A);
    allowTrims(s, 'NVDA', A);
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const summary = await runTrims({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(summary.actions.filter((a) => a.action === 'trimmed').map((a) => a.symbol)).toEqual(['NVDA-galaxy']);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => t.to)).toEqual([lc(TRIMMER)]);
  });
});

describe('alert state by market key', () => {
  it("reads each NVDA market on its own, so one's alert state never stands for another's", async () => {
    const s = curated();
    const WALLET = acct(0xbeef);
    const account = predictAccount(s.d.accounts!, WALLET);
    addAccount(s, account);
    setPosition(s, 'NVDA', account, 100n * WAD, 7_000n);
    setPosition(s, 'NVDA-galaxy', account, 100n * WAD, 3_000n);
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const r = await readHealth(signingClient({ TESTNET_RPC_URL: PRIMARY }), s.d, [WALLET]);
    const byKey = Object.fromEntries(r.byAddress.get(WALLET)!.map((p) => [p.key, p]));
    expect(Object.keys(byKey)).toEqual(expect.arrayContaining(['NVDA', 'NVDA-galaxy', 'NVDA-thesis']));
    expect(byKey.NVDA).toMatchObject({ symbol: 'NVDA', label: 'NVDA', open: true });
    expect(byKey['NVDA-galaxy']).toMatchObject({ symbol: 'NVDA', label: 'NVDA Galaxy', open: true });
    expect(byKey['NVDA-thesis']).toMatchObject({ label: 'NVDA Thesis', open: false });
    // 70% of 77% vs 30% of 62.5%: two healths, not one.
    expect(byKey.NVDA!.healthFactor).toBeCloseTo(0.77 / 0.7, 6);
    expect(byKey['NVDA-galaxy']!.healthFactor).toBeCloseTo(0.625 / 0.3, 6);
  });
});
