// The vault rate the keeper signs into setVsr meets the feed copy's bar (lead #28 of the 2026-10-24 audit): with more
// than one MAINNET_RPC_URL entry, two of them must read the same vsr.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { runVaultRates } from '../src/vaults/run';
import { fakeFetch, fakeState, KEEPER_PK, MAINNET, MAINNET_2, PRIMARY, testDeployment, THIRD, type FakeState } from './keeper-fake-chain';

/** Spark's spUSDG rate on Robinhood Chain mainnet (3.80%), and the testnet vault's cap (6%). */
const VSR = 1_000_000_001_182_641_576_793_209_935n;
const MAX = 1_000_000_001_847_694_957_439_350_562n;
const RAY = 10n ** 27n;

beforeEach(() => {
  forgetKeeperRpcFailures();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The testnet vault at 0%, so any mainnet rate in bounds is a change to copy. */
function chain(): FakeState {
  const s = fakeState(testDeployment());
  s.vsr[PRIMARY] = RAY;
  return s;
}
const env = (mainnet: string) => ({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, MAINNET_RPC_URL: mainnet });
const setVsrArgs = (s: FakeState) => s.sent.filter((t) => t.fn === 'setVsr').map((t) => t.args[0]);

describe('the mainnet vault rate the keeper copies', () => {
  it('copies nothing when the two mainnet RPCs disagree', async () => {
    const s = chain();
    s.vsr[MAINNET] = MAX;
    s.vsr[MAINNET_2] = VSR;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {} }));
    const actions = await runVaultRates(env(`${MAINNET},${MAINNET_2}`), { deployment: s.d });
    expect(setVsrArgs(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'failed', error: expect.stringContaining('disagree') })]);
  });

  it("copies nothing from one mainnet RPC alone when another is configured but down", async () => {
    const s = chain();
    s.vsr[MAINNET_2] = MAX;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: { down: true }, [MAINNET_2]: {} }));
    const actions = await runVaultRates(env(`${MAINNET},${MAINNET_2}`), { deployment: s.d });
    expect(setVsrArgs(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'failed', error: expect.stringContaining('1 of 2 mainnet RPCs answered, 2 must agree') })]);
  });

  it('copies a rate two of three mainnet RPCs agree on', async () => {
    const s = chain();
    s.vsr[MAINNET] = MAX;
    s.vsr[MAINNET_2] = VSR;
    s.vsr[THIRD] = VSR;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {}, [THIRD]: {} }));
    await runVaultRates(env(`${MAINNET},${MAINNET_2},${THIRD}`), { deployment: s.d });
    expect(setVsrArgs(s)).toEqual([VSR]);
  });

  it('copies nothing when four mainnet RPCs split two and two', async () => {
    const s = chain();
    const FOURTH = 'https://mainnet-4.rpc.invalid';
    Object.assign(s.vsr, { [MAINNET]: MAX, [MAINNET_2]: MAX, [THIRD]: VSR, [FOURTH]: VSR });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {}, [THIRD]: {}, [FOURTH]: {} }));
    await runVaultRates(env(`${MAINNET},${MAINNET_2},${THIRD},${FOURTH}`), { deployment: s.d });
    expect(setVsrArgs(s)).toEqual([]);
  });

  it('takes the one reader when only one is configured, as the feed copy does', async () => {
    const s = chain();
    s.vsr[MAINNET] = VSR;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {} }));
    await runVaultRates(env(MAINNET), { deployment: s.d });
    expect(setVsrArgs(s)).toEqual([VSR]);
  });

  it("still refuses an agreed rate outside the testnet vault's bounds", async () => {
    const s = chain();
    s.vsr[MAINNET] = MAX + 1n;
    s.vsr[MAINNET_2] = MAX + 1n;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {} }));
    const actions = await runVaultRates(env(`${MAINNET},${MAINNET_2}`), { deployment: s.d });
    expect(setVsrArgs(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'skipped', reason: expect.stringContaining('outside') })]);
  });
});
