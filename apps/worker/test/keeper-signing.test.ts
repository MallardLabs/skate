import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { MAINNET_FEEDS, MAINNET_VAULTS } from '../src/keeper/config';
import { runKeeper } from '../src/keeper/run';
import { GAS_CAPS } from '../src/keeper/send';
import { runRates } from '../src/rates/run';
import { runVaultRates } from '../src/vaults/run';
import { asKv, fakeKv } from './fake-kv';
import { fakeFetch, fakeState, KEEPER, KEEPER_PK, MAINNET, MAINNET_2, PRIMARY, setPosition, testDeployment, THIRD, type FakeState } from './keeper-fake-chain';

const TESTNET_RPC_URL = `${PRIMARY},${THIRD}`;
const lc = (a: string) => a.toLowerCase();

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The rate keeper with collateral to borrow against on cbBTC, whose 10% utilization is far under a 20% APY target. */
function ratesChain(): FakeState {
  const s = fakeState(testDeployment());
  setPosition(s, 'cbBTC', KEEPER, 1_000n * 10n ** 8n, 0n);
  return s;
}
const RATES_ENV = { KEEPER_PK, RATE_TARGETS: '{"cbBTC":0.2}', TESTNET_RPC_URL };

describe('the rate keeper signs only from the first-party RPC (A:H628, A:H633)', () => {
  it('reads and sends nothing through a third party when the first party is down', async () => {
    const s = ratesChain();
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: { down: true }, [THIRD]: {} }));
    const summary = await runRates(RATES_ENV, { deployment: s.d });
    expect(s.calls.filter((c) => c.url === THIRD)).toEqual([]);
    expect(s.sent).toEqual([]);
    expect(summary.error).toBeDefined();
  });

  it('borrows through the first party, its gas padded and capped', async () => {
    const s = ratesChain();
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [THIRD]: {} }));
    await runRates(RATES_ENV, { deployment: s.d });
    expect(s.sent.map((t) => ({ url: t.url, fn: t.fn, gas: t.gas }))).toEqual([{ url: PRIMARY, fn: 'borrow', gas: 260_000n }]);
  });

  it('refuses a borrow whose estimate is past its cap', async () => {
    const s = ratesChain();
    s.gas = () => 30_000_000n;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [THIRD]: {} }));
    const summary = await runRates(RATES_ENV, { deployment: s.d });
    expect(s.sent).toEqual([]);
    expect(summary.moves.find((m) => m.market === 'cbBTC')).toMatchObject({ action: 'failed', error: expect.stringContaining(`borrow cap (${GAS_CAPS.borrow})`) });
  });
});

describe('the vault keeper signs only from the first-party RPC', () => {
  it('reads and sends nothing through a third party when the first party is down', async () => {
    const s = fakeState(testDeployment());
    s.vsr[MAINNET] = 1_000_000_001_182_641_576_793_209_935n;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: { down: true }, [THIRD]: {}, [MAINNET]: {} }));
    await runVaultRates({ KEEPER_PK, TESTNET_RPC_URL, MAINNET_RPC_URL: MAINNET }, { deployment: s.d });
    expect(s.calls.filter((c) => c.url === THIRD)).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it('sets the rate through the first party', async () => {
    const s = fakeState(testDeployment());
    s.vsr[MAINNET] = 1_000_000_001_182_641_576_793_209_935n;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [THIRD]: {}, [MAINNET]: {} }));
    const actions = await runVaultRates({ KEEPER_PK, TESTNET_RPC_URL, MAINNET_RPC_URL: MAINNET }, { deployment: s.d });
    expect(actions).toEqual([expect.objectContaining({ action: 'updated' })]);
    expect(s.sent.map((t) => ({ url: t.url, to: lc(t.to), fn: t.fn }))).toEqual([{ url: PRIMARY, to: lc(s.d.markets.find((m) => m.vault)!.collateral.address), fn: 'setVsr' }]);
    expect(MAINNET_VAULTS.spUSDG).toBeDefined();
  });
});

describe('the price keeper signs only from the first-party RPC', () => {
  const FEED = '0x00000000000000000000000000000000000fee01';
  const env = { KEEPER_PK, TESTNET_RPC_URL, MAINNET_RPC_URL: MAINNET, FEED_NVDA: FEED, FEED_MSTR: '', FEED_CBBTC: '', FEED_SYRUPUSDG: '', FEED_USDG: '' };
  const chain = () => {
    const s = fakeState(testDeployment());
    s.rounds.set(lc(MAINNET_FEEDS.NVDA!), { answer: 181n * 10n ** 8n, updatedAt: s.now - 30n });
    s.rounds.set(lc(FEED), { answer: 180n * 10n ** 8n, updatedAt: s.now - 600n });
    return s;
  };

  it('copies nothing when the first party is down, whatever a third party says', async () => {
    const s = chain();
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: { down: true }, [THIRD]: {}, [MAINNET]: {} }));
    await runKeeper(env);
    expect(s.calls.filter((c) => c.url === THIRD)).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it('sends setAnswer through the first party, its gas padded', async () => {
    const s = chain();
    s.gas = () => 40_000n;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [THIRD]: {}, [MAINNET]: {} }));
    await runKeeper(env);
    expect(s.sent.map((t) => ({ url: t.url, to: lc(t.to), fn: t.fn, gas: t.gas }))).toEqual([{ url: PRIMARY, to: FEED, fn: 'setAnswer', gas: 52_000n }]);
  });
});

describe('mainnet rounds the price keeper copies (A:F-11, B:L-58)', () => {
  const FEED = '0x00000000000000000000000000000000000fee01';
  const NVDA_MAINNET = lc(MAINNET_FEEDS.NVDA!);
  const env = (mainnet: string) => ({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, MAINNET_RPC_URL: mainnet, FEED_NVDA: FEED, FEED_MSTR: '', FEED_CBBTC: '', FEED_SYRUPUSDG: '', FEED_USDG: '' });
  const chain = () => {
    const s = fakeState(testDeployment());
    s.rounds.set(NVDA_MAINNET, { answer: 181n * 10n ** 8n, updatedAt: s.now - 30n });
    s.rounds.set(lc(FEED), { answer: 180n * 10n ** 8n, updatedAt: s.now - 600n });
    return s;
  };
  /** A mainnet RPC that says NVDA is 15% higher than it is. */
  const lies = (s: FakeState) => ({
    liar: (fn: string, to: string) => (fn === 'latestRoundData' && to === NVDA_MAINNET ? { value: [1n, 208n * 10n ** 8n, s.now - 30n, s.now - 30n, 1n] } : undefined),
  });

  it('copies nothing when the two mainnet RPCs disagree', async () => {
    const s = chain();
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: lies(s), [MAINNET_2]: {} }));
    const summary = await runKeeper(env(`${MAINNET},${MAINNET_2}`));
    expect(s.sent).toEqual([]);
    expect(summary.results.find((r) => r.feed === 'NVDA')).toMatchObject({ action: 'failed', error: expect.stringContaining('disagree') });
  });

  it('copies a round two mainnet RPCs agree on', async () => {
    const s = chain();
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {} }));
    await runKeeper(env(`${MAINNET},${MAINNET_2}`));
    expect(s.sent.map((t) => t.args[0])).toEqual([181n * 10n ** 8n]);
  });

  it("keeps each feed's window anchor in KEEPER KV, and tells the operator about a move it won't copy", async () => {
    const s = chain();
    const kv = fakeKv();
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {} }));
    await runKeeper({ ...env(MAINNET), KEEPER: asKv(kv) });
    expect(JSON.parse(kv.store.get('keeper:anchors:v1')!.value)).toMatchObject({ NVDA: { answer: String(180n * 10n ** 8n) } });
    // Mainnet then says 18% more than the window's start, and the testnet feed already took the first 0.5%.
    s.rounds.set(lc(FEED), { answer: 181n * 10n ** 8n, updatedAt: s.now - 10n });
    s.rounds.set(NVDA_MAINNET, { answer: 2_160n * 10n ** 7n, updatedAt: s.now - 5n });
    s.sent.length = 0;
    const errors = vi.mocked(console.error);
    errors.mockClear();
    await runKeeper({ ...env(MAINNET), KEEPER: asKv(kv) });
    expect(s.sent.map((t) => t.args[0])).toEqual([2_160n * 10n ** 7n]);
    s.rounds.set(NVDA_MAINNET, { answer: 2_200n * 10n ** 7n, updatedAt: s.now - 4n });
    s.sent.length = 0;
    await runKeeper({ ...env(MAINNET), KEEPER: asKv(kv) });
    expect(s.sent).toEqual([]);
    expect(errors.mock.calls.some((c) => String(c[0]).includes("NVDA moved 22% this window"))).toBe(true);
  });
});

describe('a feed the operator set by hand', () => {
  const FEED = '0x00000000000000000000000000000000000fee02';
  const CBBTC_MAINNET = lc(MAINNET_FEEDS.CBBTC!);
  const env = (kv: ReturnType<typeof fakeKv>) => ({
    KEEPER_PK,
    TESTNET_RPC_URL: PRIMARY,
    MAINNET_RPC_URL: MAINNET,
    FEED_NVDA: '',
    FEED_MSTR: '',
    FEED_CBBTC: FEED,
    FEED_SYRUPUSDG: '',
    FEED_USDG: '',
    KEEPER: asKv(kv),
  });

  it('starts a new window at the answer set by hand, so the keeper refreshes it and copies the moves after it', async () => {
    const s = fakeState(testDeployment());
    const kv = fakeKv();
    // The window began at 100,000 an hour ago; mainnet moved 25%, the keeper refused it, and the operator set it.
    await kv.put('keeper:anchors:v1', JSON.stringify({ CBBTC: { answer: String(100_000n * 10n ** 8n), at: Date.now() - 3_600_000 } }));
    s.rounds.set(CBBTC_MAINNET, { answer: 125_000n * 10n ** 8n, updatedAt: s.now - 30n });
    s.rounds.set(lc(FEED), { answer: 125_000n * 10n ** 8n, updatedAt: s.now - 400n });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {} }));
    const first = await runKeeper(env(kv));
    expect(first.results.find((r) => r.feed === 'CBBTC')).toMatchObject({ action: 'updated', reason: 'new round' });
    s.sent.length = 0;
    s.rounds.set(CBBTC_MAINNET, { answer: 126_250n * 10n ** 8n, updatedAt: s.now - 5n });
    await runKeeper(env(kv));
    expect(s.sent.map((t) => t.args[0])).toEqual([126_250n * 10n ** 8n]);
  });
});

describe('mainnet rounds never go back (A:H635)', () => {
  const FEED = '0x00000000000000000000000000000000000fee03';
  const MAINNET_3 = 'https://mainnet-3.rpc.invalid';
  const CBBTC_MAINNET = lc(MAINNET_FEEDS.CBBTC!);
  const env = (mainnet: string, kv: ReturnType<typeof fakeKv>) => ({
    KEEPER_PK,
    TESTNET_RPC_URL: PRIMARY,
    MAINNET_RPC_URL: mainnet,
    FEED_NVDA: '',
    FEED_MSTR: '',
    FEED_CBBTC: FEED,
    FEED_SYRUPUSDG: '',
    FEED_USDG: '',
    KEEPER: asKv(kv),
  });

  it('skips an agreed round older than the one it copied, though the market is open', async () => {
    const s = fakeState(testDeployment());
    const kv = fakeKv();
    s.rounds.set(CBBTC_MAINNET, { answer: 101_000n * 10n ** 8n, updatedAt: s.now - 30n });
    s.rounds.set(lc(FEED), { answer: 100_000n * 10n ** 8n, updatedAt: s.now - 600n });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {} }));
    await runKeeper(env(`${MAINNET},${MAINNET_2}`, kv));
    expect(s.sent.map((t) => t.args[0])).toEqual([101_000n * 10n ** 8n]);
    s.sent.length = 0;
    // Then two of three providers, served by a lagging node, agree on the round before.
    const lagging = {
      liar: (fn: string, to: string) => (fn === 'latestRoundData' && to === CBBTC_MAINNET ? { value: [1n, 100_500n * 10n ** 8n, s.now - 300n, s.now - 300n, 1n] } : undefined),
    };
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: lagging, [MAINNET_3]: lagging }));
    const summary = await runKeeper(env(`${MAINNET},${MAINNET_2},${MAINNET_3}`, kv));
    expect(s.sent).toEqual([]);
    expect(summary.results.find((r) => r.feed === 'CBBTC')).toMatchObject({ action: 'skipped', reason: 'older than the mainnet round copied' });
  });
});
