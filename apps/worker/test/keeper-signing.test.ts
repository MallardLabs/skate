import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { MAINNET_FEEDS, MAINNET_VAULTS } from '../src/keeper/config';
import { runKeeper } from '../src/keeper/run';
import { GAS_CAPS } from '../src/keeper/send';
import { runRates } from '../src/rates/run';
import { runVaultRates } from '../src/vaults/run';
import { fakeFetch, fakeState, KEEPER, KEEPER_PK, MAINNET, PRIMARY, setPosition, testDeployment, THIRD, type FakeState } from './keeper-fake-chain';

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
    s.gas = () => 60_000n;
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
