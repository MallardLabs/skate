/**
 * A chunk fill waits on every answer of the factory's open check but "ok", and says which: a pool far under the oracle
 * and another refusal are the chain's answers, not a check that couldn't be read (2026-10-29 final N-4).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { runChunks } from '../src/chunks/run';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { asKv, fakeKv } from './fake-kv';
import { acct, addAccount, addOrder, fakeFetch, fakeState, KEEPER_PK, PRIMARY, sends, setPosition, testDeployment, type FakeState } from './keeper-fake-chain';

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const A = acct(0xa1);

/** A current account with 100 NVDA at 40% LTV and a due NVDA order, on a chain whose clock is the worker's. */
function withOrder(): FakeState {
  const s = fakeState(testDeployment());
  s.now = BigInt(Math.floor(Date.now() / 1000));
  addAccount(s, A, 'current');
  setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 4_000n);
  addOrder(s, A, 'NVDA');
  return s;
}

async function run(s: FakeState) {
  vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
  return runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
}

const fills = (s: FakeState) => sends(s).filter((t) => t.fn === 'fillChunk');

describe("a chunk fill waits on the open check's own answers (N-4)", () => {
  it('waits while the pool trades far under the oracle, and says so', async () => {
    const s = withOrder();
    s.checkOpenError.NVDA = 'PoolBelowOracle';
    const actions = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'pool under the oracle' })]);
  });

  it('waits on any other refusal, and says it was refused', async () => {
    const s = withOrder();
    s.checkOpenError.NVDA = 'OracleUnavailable';
    const actions = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'open check refused' })]);
  });

  it('still waits, as unknown, on a check that failed without a revert', async () => {
    const s = withOrder();
    s.failCheckOpen.add('NVDA');
    const actions = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'open check unknown' })]);
  });
});
