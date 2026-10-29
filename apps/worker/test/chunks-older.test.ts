import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { runChunks } from '../src/chunks/run';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { asKv, fakeKv, type FakeKv } from './fake-kv';
import { acct, addAccount, addOrder, fakeFetch, fakeState, KEEPER_PK, PRIMARY, sends, testDeployment, type FakeState } from './keeper-fake-chain';

// 2026-10-24 audit, lead 9: older factories' order sets were read from their first account every run, with the read
// time the current factory left. A prefix of orders still inside their deadline that took that time kept every
// past-deadline order after it from ever being ended.

const lc = (a: string) => a.toLowerCase();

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

/** `live` previous-version accounts with an order inside its deadline, then one past it. */
function olderSet(live: number): { s: FakeState; late: string } {
  const s = fakeState(testDeployment());
  for (let i = 0; i < live; i++) {
    const a = acct(0x40000 + i);
    addAccount(s, a, 'previous');
    addOrder(s, a, 'NVDA');
  }
  const late = acct(0x4ffff);
  addAccount(s, late, 'previous');
  addOrder(s, late, 'NVDA', { deadline: Number(s.now) - 10 });
  return { s, late: lc(late) };
}

/** The worker's clock at the chain's time; each page of an order set takes `msPerPage` to read (a slow RPC). */
function slowPages(s: FakeState, msPerPage: number) {
  let ms = Number(s.now) * 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => ms);
  const inner = fakeFetch(s, { [PRIMARY]: {} });
  const pages = () => s.calls.filter((c) => c.fn === 'accountsWithOrdersPage').length;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const before = pages();
    const res = await inner(input, init);
    if (pages() > before) ms += msPerPage;
    return res;
  });
  return { starts: () => s.calls.filter((c) => c.fn === 'accountsWithOrdersPage').map((c) => JSON.parse(c.args!)[0] as string) };
}

const run = (s: FakeState, kv: FakeKv) => runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(kv) } as never, { deployment: s.d });

describe("older factories' order sets (2026-10-24 lead 9)", () => {
  it('pick up where the last run stopped, so a past-deadline order behind a long prefix is ended', async () => {
    const { s, late } = olderSet(200);
    // One page eats the whole read budget.
    const { starts } = slowPages(s, 11_000);
    const kv = fakeKv();
    await run(s, kv);
    await run(s, kv);
    expect(starts()).toEqual(['0', '200']);
    expect(sends(s).map((t) => `${t.fn} ${t.to}`)).toEqual([`expireOrder ${late}`]);
  });

  it('keep their place without a write while every run reads them in full', async () => {
    const { s, late } = olderSet(3);
    slowPages(s, 0);
    const kv = fakeKv();
    await run(s, kv);
    await run(s, kv);
    expect(sends(s).map((t) => `${t.fn} ${t.to}`)).toEqual([`expireOrder ${late}`]);
    expect(kv.ops.filter((o) => o.startsWith('put chunks:'))).toEqual([]);
  });
});
