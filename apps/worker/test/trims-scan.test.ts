import { robinhoodTestnet } from 'viem/chains';
import type { Address } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { BASE_SEPOLIA, ROBINHOOD_TESTNET, type KeeperChain } from '../src/keeper/chains';
import { nextStart } from '../src/state';
import { runTrims } from '../src/trims/run';
import { asKv, fakeKv, type FakeKv } from './fake-kv';
import { acct, addAccount, allowTrims, fakeFetch, fakeState, HEAD, KEEPER_PK, PRIMARY, sends, setPosition, testDeployment, type FakeState } from './keeper-fake-chain';

// 2026-10-24 audit #25: a run that spends its scan budget on the known borrowers it reads first must not start at the
// front again next run, and must not move the account rotation past a page it never read.

const lc = (a: string) => a.toLowerCase();
const FAKE_BASE: KeeperChain = { ...BASE_SEPOLIA, chain: robinhoodTestnet, readUrls: () => [PRIMARY], signingUrl: () => PRIMARY, signingUrls: () => [PRIMARY] };

let warnings: string[] = [];
beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  warnings = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation((...a) => void warnings.push(a.map(String).join(' ')));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * 750 accounts on the current factory (three pages of the rotation), the first 500 of them known borrowers in the index
 * (read to the head, so no logs add any), all owing on NVDA; accounts 0 and 250 of them inside its trim band.
 */
function crowdedIndex(chain: KeeperChain = ROBINHOOD_TESTNET) {
  const s = fakeState(testDeployment());
  const accounts = Array.from({ length: 750 }, (_, i) => acct(0x30000 + i));
  for (const a of accounts) addAccount(s, a);
  const known = accounts.slice(0, 500);
  for (const a of known) setPosition(s, 'NVDA', a, 100n * 10n ** 18n, 5_000n);
  for (const a of [known[0]!, known[250]!]) {
    setPosition(s, 'NVDA', a, 100n * 10n ** 18n, 7_550n);
    allowTrims(s, 'NVDA', a);
  }
  const kv = fakeKv();
  const version = s.d.accounts!.version;
  const index = { block: Number(HEAD), accounts: Object.fromEntries(known.map((a) => [lc(a), version])), at: Date.now() };
  kv.store.set(`${chain.kvPrefix}trims:borrowers:v1`, { value: JSON.stringify(index) });
  return { s, kv, known };
}

/** One run; with `jump`, the clock passes the scan budget as soon as the first page of known borrowers is read. */
async function runOnce(s: FakeState, kv: FakeKv, known: readonly Address[], jump: boolean, chain: KeeperChain = ROBINHOOD_TESTNET) {
  const seeded = new Set(known.map(lc));
  const realNow = Date.now.bind(Date);
  let skew = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
  const inner = fakeFetch(s, { [PRIMARY]: {} });
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const before = s.calls.length;
    const res = await inner(input, init);
    const readKnown = s.calls.slice(before).some((c) => c.fn === 'position' && seeded.has(lc((JSON.parse(c.args!) as string[])[1]!)));
    if (jump && readKnown) skew = 13_000;
    return res;
  });
  const sentBefore = s.sent.length;
  try {
    const env = { KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(kv) };
    const summary = await runTrims(env as never, { deployment: s.d, chain });
    const trimmed = s.sent.slice(sentBefore).filter((t) => t.fn === 'preLiquidate').map((t) => lc(t.args[0] as string));
    return { summary, trimmed };
  } finally {
    clock.mockRestore();
  }
}

const saved = (kv: FakeKv, key: string) => JSON.parse(kv.store.get(key)?.value ?? 'null') as unknown;

describe('known borrowers past the budget (2026-10-24 #25)', { timeout: 60_000 }, () => {
  it('trims both in-band borrowers in one run while the budget lasts (control)', async () => {
    const { s, kv, known } = crowdedIndex();
    const { trimmed } = await runOnce(s, kv, known, false);
    expect(trimmed.sort()).toEqual([lc(known[0]!), lc(known[250]!)].sort());
  });

  it('picks up the next run where the budget ran out, so every known borrower is read within a few runs', async () => {
    const { s, kv, known } = crowdedIndex();
    const first = await runOnce(s, kv, known, true);
    expect(warnings).toContain('[trims] budget spent after 250/500 known borrowers');
    expect(first.trimmed).toEqual([lc(known[0]!)]);
    const second = await runOnce(s, kv, known, true);
    expect(second.trimmed).toEqual([lc(known[250]!)]);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toHaveLength(2);
  });

  it('resumes at the first borrower it never read when the ones it read paid off and left the index', async () => {
    const { s, kv, known } = crowdedIndex();
    // A hundred of the first page owe nothing any more: the run drops them from the index as it reads them.
    for (const a of known.slice(100, 200)) setPosition(s, 'NVDA', a, 100n * 10n ** 18n, 0n);
    const first = await runOnce(s, kv, known, true);
    expect(first.trimmed).toEqual([lc(known[0]!)]);
    const second = await runOnce(s, kv, known, true);
    expect(second.trimmed).toEqual([lc(known[250]!)]);
  });

  it('moves the rotation past a first page that failed, but not past one it never got to', () => {
    expect(nextStart(1, 1, 5)).toBe(2);
    expect(nextStart(1, 1, 5, true)).toBe(1);
    expect(nextStart(1, 3, 5, true)).toBe(3);
  });

  it("leaves the account rotation's start alone when the budget is gone before it reads a page", async () => {
    const { s, kv, known } = crowdedIndex();
    for (let run = 0; run < 2; run++) {
      const { summary } = await runOnce(s, kv, known, true);
      expect(summary.pages).toEqual({ read: 0, total: 3 });
      expect(saved(kv, 'trims:startPage:v1') ?? 0).toBe(0);
    }
  });

  it("keeps Base Sepolia's cursor under its own prefix", async () => {
    const { s, kv, known } = crowdedIndex(FAKE_BASE);
    const first = await runOnce(s, kv, known, true, FAKE_BASE);
    const second = await runOnce(s, kv, known, true, FAKE_BASE);
    expect([...first.trimmed, ...second.trimmed]).toEqual([lc(known[0]!), lc(known[250]!)]);
    expect([...kv.store.keys()].filter((k) => k.startsWith('trims:'))).toEqual([]);
  });
});
