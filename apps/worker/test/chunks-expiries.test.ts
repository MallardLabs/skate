import type { Address } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { runChunks } from '../src/chunks/run';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { BASE_SEPOLIA, type KeeperChain } from '../src/keeper/chains';
import { nextEntry } from '../src/state';
import { asKv, fakeKv } from './fake-kv';
import { acct, addAccount, addOrder, fakeFetch, fakeState, KEEPER_PK, PRIMARY, sends, setPosition, testDeployment, type FakeState } from './keeper-fake-chain';

// 2026-10-24 audit, lead 8: past-deadline orders went out before every due fill, as many as the run's budget allowed.
// Orders are cheap to place with a deadline a second away and expireOrder is anyone's call, so a flood of them could
// take each run from the fills; and the cursor then moved past the account it started on, which no send had reached.

const lc = (a: string) => a.toLowerCase();
const A = acct(0xa1);
/** Base Sepolia's settings, on the fake chain (which answers as chain 46630). */
const FAKE_BASE: KeeperChain = { ...BASE_SEPOLIA, chain: robinhoodTestnet, readUrls: () => [PRIMARY], signingUrl: () => PRIMARY, signingUrls: () => [PRIMARY] };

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

/** A due NVDA order in A, the first account of the order set, and `n` accounts after it with an order past its deadline. */
function flood(n: number): { s: FakeState; late: string[] } {
  const s = fakeState(testDeployment());
  addAccount(s, A);
  setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 4_000n);
  addOrder(s, A, 'NVDA');
  const late: string[] = [];
  for (let i = 0; i < n; i++) {
    const e = acct(0xe000 + i);
    addAccount(s, e);
    // The last one added is the longest past its deadline.
    addOrder(s, e, 'NVDA', { deadline: Number(s.now) - 10 - i });
    late.push(lc(e));
  }
  return { s, late };
}

/** The worker's clock at the chain's time; each transaction takes `msPerSend` to land (a slow chain). */
function slowChain(s: FakeState, msPerSend: number) {
  let ms = Number(s.now) * 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => ms);
  const inner = fakeFetch(s, { [PRIMARY]: {} });
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const before = s.sent.length;
    const res = await inner(input, init);
    if (s.sent.length > before) ms += msPerSend;
    return res;
  });
}

const run = (s: FakeState, kv = fakeKv(), chain?: KeeperChain) =>
  runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(kv) } as never, { deployment: s.d, ...(chain && { chain }) });

describe('past-deadline orders and due fills share the run (2026-10-24 lead 8)', () => {
  it('a flood of past-deadline orders leaves the due fill its turn', async () => {
    const { s } = flood(10);
    slowChain(s, 4_000);
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'fillChunk').map((t) => t.to)).toEqual([lc(A)]);
  });

  it('ends a few a run, the longest past their deadline first', async () => {
    const { s, late } = flood(10);
    slowChain(s, 4_000);
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'expireOrder').map((t) => t.to)).toEqual(late.slice(-3).reverse());
  });

  it('ends the rest in later runs', async () => {
    const { s } = flood(5);
    slowChain(s, 1_000);
    const kv = fakeKv();
    await run(s, kv);
    await run(s, kv);
    expect(sends(s).filter((t) => t.fn === 'expireOrder')).toHaveLength(5);
  });

  it('does the same on Base Sepolia', async () => {
    const { s } = flood(10);
    slowChain(s, 4_000);
    await run(s, fakeKv(), FAKE_BASE);
    expect(sends(s).filter((t) => t.fn === 'fillChunk').map((t) => t.to)).toEqual([lc(A)]);
    expect(sends(s).filter((t) => t.fn === 'expireOrder')).toHaveLength(3);
  });
});

describe('the cursor when other accounts spent the budget (2026-10-24 lead 8)', () => {
  it("stays on the run's first account when no send reached it", async () => {
    const s = fakeState(testDeployment());
    // Twelve accounts read after it (the set is read from its end) whose fills have waited longer: they go first, and
    // use the budget up.
    for (let i = 0; i < 12; i++) {
      const b = acct(0xb000 + i);
      addAccount(s, b);
      setPosition(s, 'NVDA', b, 100n * 10n ** 18n, 4_000n);
      addOrder(s, b, 'NVDA', { lastFill: Number(s.now) - 600 });
    }
    addAccount(s, A);
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 4_000n);
    addOrder(s, A, 'NVDA');
    slowChain(s, 4_000);
    const kv = fakeKv();
    await run(s, kv);
    expect(sends(s).some((t) => t.to === lc(A))).toBe(false);
    // A's place in the set, the last.
    expect(kv.store.get('chunks:start:v3')?.value).toBe('12');
  });

  it('reads every account the set holds all pass, though the factory moves its last account into a gap (2026-10-29 S-04)', async () => {
    // 800 accounts with an order, two pages (400) a run: a pass is two runs. The last one's fill is due.
    const s = fakeState(testDeployment());
    const fac = s.factories.get(lc(s.d.accounts!.factory))!;
    for (let i = 0; i < 800; i++) {
      const a = acct(0x40000 + i);
      addAccount(s, a);
      addOrder(s, a, 'NVDA', { lastFill: Number(s.now) });
    }
    const last = fac.withOrders[799]!;
    setPosition(s, 'NVDA', last, 100n * 10n ** 18n, 4_000n);
    s.orders.get(lc(last))![0]!.order.lastFill = Number(s.now) - 120;
    // Each page read takes 6 s of the 10 s read budget.
    let ms = Number(s.now) * 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => ms);
    const inner = fakeFetch(s, { [PRIMARY]: {} });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const pages = s.calls.filter((c) => c.fn === 'accountsWithOrdersPage').length;
      const res = await inner(input, init);
      ms += 6_000 * (s.calls.filter((c) => c.fn === 'accountsWithOrdersPage').length - pages);
      return res;
    });
    const kv = fakeKv();
    const readBy: Address[][] = [];
    const runOnce = async () => {
      const set = [...fac.withOrders];
      const from = s.calls.length;
      await run(s, kv);
      readBy.push(
        s.calls.slice(from).filter((c) => c.fn === 'accountsWithOrdersPage').flatMap((c) => {
          const [start, count] = (JSON.parse(c.args!) as string[]).map(Number) as [number, number];
          return set.slice(start, start + count);
        }),
      );
      return set;
    };
    const before = await runOnce();
    // One the first run read loses its last order: the factory moves its last account into the gap.
    const gap = fac.withOrders.findIndex((a) => readBy[0]!.includes(a) && a !== last);
    fac.withOrders[gap] = fac.withOrders.pop()!;
    const after = await runOnce();
    const read = new Set(readBy.flat().map(lc));
    expect(before.filter((a) => after.includes(a) && !read.has(lc(a)))).toEqual([]);
    expect(sends(s).filter((t) => t.fn === 'fillChunk').map((t) => t.to)).toEqual([lc(last)]);
  });

  it('moves one on from an account that was reached and ate the budget, and stays on one that was not', () => {
    expect(nextEntry(40, 40, 150)).toBe(41);
    expect(nextEntry(40, 40, 150, true)).toBe(40);
    expect(nextEntry(40, 52, 150, true)).toBe(52);
    expect(nextEntry(40, null, 150, true)).toBe(40);
  });
});
