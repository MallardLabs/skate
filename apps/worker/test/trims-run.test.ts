import type { MarketSnapshot } from '@skate/sdk';
import { maxUint256, type Address } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import * as trims from '../src/trims/run';
import { asKv, fakeKv } from './fake-kv';
import {
  acct,
  addAccount,
  allowTrims,
  fakeFetch,
  fakeState,
  HEAD,
  KEEPER,
  KEEPER_PK,
  marketOf,
  PRIMARY,
  sends,
  setPosition,
  testDeployment,
  THIRD,
  type FakeState,
} from './keeper-fake-chain';

const lc = (a: string) => a.toLowerCase();
const { runTrims } = trims;

let errors: string[] = [];
beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.map(String).join(' ')));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const A = acct(0xa1);

/** One v8 account inside NVDA's trim band (75.5% LTV; trims start at 74%), trims on. */
function inBand(): FakeState {
  const s = fakeState(testDeployment());
  addAccount(s, A);
  setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 7_550n);
  allowTrims(s, 'NVDA', A);
  return s;
}

async function run(s: FakeState, env: Record<string, unknown> = {}, endpoints: Record<string, object> = { [PRIMARY]: {} }) {
  vi.stubGlobal('fetch', fakeFetch(s, endpoints));
  const kv = (env.KEEPER as ReturnType<typeof fakeKv> | undefined) ?? fakeKv();
  return runTrims({ KEEPER_PK, TESTNET_RPC_URL: Object.keys(endpoints).join(','), ...env, KEEPER: asKv(kv) } as never, { deployment: s.d });
}

describe('trims trust only the pinned trim contract (A:F-13, B:M-6)', () => {
  it('approves only what the run trims repay, to the pinned contract, never maxUint256', async () => {
    const s = inBand();
    await run(s);
    const pl = lc(marketOf(s, 'NVDA').preLiquidation!);
    const approve = sends(s).find((t) => t.fn === 'approve')!;
    expect(approve.to).toBe(lc(s.d.usdg));
    expect(lc(approve.args[0] as string)).toBe(pl);
    const amount = approve.args[1] as bigint;
    expect(amount).toBeLessThan(maxUint256 / 2n);
    // The trim repays about 12% of 13,590 USDG of debt.
    expect(amount).toBeGreaterThan(1_000n * 10n ** 6n);
    expect(amount).toBeLessThan(2_500n * 10n ** 6n);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => t.to)).toEqual([pl]);
  });

  it("doesn't approve again while what's left covers the run's trims", async () => {
    const s = inBand();
    s.allowance.set(`${lc(KEEPER)}:${lc(marketOf(s, 'NVDA').preLiquidation!)}`, 10n ** 12n);
    await run(s);
    expect(sends(s).map((t) => t.fn)).toEqual(['preLiquidate']);
  });

  it('names why a market is left out: no pin match, unknown trims, a paused price', () => {
    const nvda = testDeployment().markets.find((m) => m.symbol === 'NVDA')!;
    const snap = (o: Partial<MarketSnapshot>) =>
      ({ market: nvda, openCheck: 'ok', trimsUnknown: false, trims: { address: nvda.preLiquidation, preLltv: 1n }, ...o }) as MarketSnapshot;
    expect(trims.trimSkipReason(snap({}))).toBeNull();
    expect(trims.trimSkipReason(snap({ trims: { address: acct(0xbad) } as MarketSnapshot['trims'] }))).toBe('trim contract not pinned');
    expect(trims.trimSkipReason(snap({ trims: null, trimsUnknown: true }))).toBe('trims unknown');
    expect(trims.trimSkipReason(snap({ trims: null }))).toBe('no trims');
    expect(trims.trimSkipReason(snap({ openCheck: 'paused' }))).toBe('price paused');
  });

  it('revokes an allowance the keeper gave a contract no market pins, and leaves the pinned ones and Morpho alone', async () => {
    const s = inBand();
    const FOREIGN = acct(0xbad1) as Address;
    const pl = marketOf(s, 'cbBTC').preLiquidation!;
    for (const spender of [FOREIGN, pl, s.d.morpho]) {
      s.approvalLogs.push({ block: HEAD - 1_000n, owner: KEEPER, spender });
      s.allowance.set(`${lc(KEEPER)}:${lc(spender)}`, maxUint256);
    }
    // The keeper's Approval logs are read from block 0, a few windows a run, until caught up.
    const kv = fakeKv();
    for (let i = 0; i < 6; i++) await run(s, { KEEPER: kv });
    const revokes = sends(s).filter((t) => t.fn === 'approve' && t.args[1] === 0n);
    expect(revokes.map((t) => lc(t.args[0] as string))).toEqual([lc(FOREIGN)]);
  });
});

describe('a market that fails or pauses (B:L-30, A:H623, B:L-7)', () => {
  it("one market's failing snapshot doesn't stop trims on the others", async () => {
    const s = inBand();
    s.revertPrice.add('syrupUSDG');
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toHaveLength(1);
    expect(errors.some((e) => e.includes('[trims] syrupUSDG snapshot failed'))).toBe(true);
  });

  it('trims nothing on a market whose price is paused', async () => {
    const s = inBand();
    s.checkOpenError.NVDA = 'PricePaused';
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toEqual([]);
  });
});

describe('trims sign only from the first-party RPC (A:H628)', () => {
  it('reads and sends nothing through a third party', async () => {
    const s = inBand();
    await run(s, {}, { [PRIMARY]: { down: true }, [THIRD]: {} }).catch(() => undefined);
    expect(s.calls.filter((c) => c.url === THIRD)).toEqual([]);
    expect(s.sent).toEqual([]);
  });
});

describe('every factory whose accounts may hold positions (A:F-12, B:M-3)', () => {
  it('pages the previous factory with accountCount and accountsPage, and trims its accounts', async () => {
    const s = fakeState(testDeployment());
    const A71 = acct(0xa71);
    addAccount(s, A71, 'previous');
    setPosition(s, 'NVDA', A71, 100n * 10n ** 18n, 7_550n);
    allowTrims(s, 'NVDA', A71);
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => lc(t.args[0] as string))).toEqual([lc(A71)]);
  });

  it('pages older factories from v5 on', async () => {
    const s = fakeState(testDeployment());
    const older = [acct(0xa7), acct(0xa6), acct(0xa5)];
    [7, 6, 5].forEach((v, i) => {
      addAccount(s, older[i]!, v);
      setPosition(s, 'NVDA', older[i]!, 100n * 10n ** 18n, 7_550n);
      allowTrims(s, 'NVDA', older[i]!);
    });
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => lc(t.args[0] as string)).sort()).toEqual(older.map(lc).sort());
  });

  it("logs a factory it can't read", async () => {
    const s = inBand();
    s.factories.get(lc(s.d.previousAccounts!.factory))!.unreadable = true;
    await run(s);
    expect(errors.some((e) => e.includes('[trims] v7.1 factory') && e.includes('unreadable'))).toBe(true);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toHaveLength(1);
  });
});

describe('borrowers first, every account slowly (B:M-5, A:NV-07, 10-18:DOS-2)', { timeout: 60_000 }, () => {
  /** 2,000 empty accounts on the current factory, the last of them inside NVDA's trim band. */
  function crowded(): { s: FakeState; last: Address } {
    const s = fakeState(testDeployment());
    for (let i = 0; i < 2_000; i++) addAccount(s, acct(0x10000 + i));
    const last = acct(0x10000 + 1_999);
    setPosition(s, 'NVDA', last, 100n * 10n ** 18n, 7_550n);
    allowTrims(s, 'NVDA', last);
    s.borrowLogs.push({ block: BigInt(s.d.deployedAtBlock) + 1_000n, id: marketOf(s, 'NVDA').id, onBehalf: last });
    return { s, last };
  }

  it('trims a borrower its Borrow log names, while reading only a few pages of every account a run', async () => {
    const { s, last } = crowded();
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => lc(t.args[0] as string))).toEqual([lc(last)]);
    const positionReads = s.calls.filter((c) => c.fn === 'position').length;
    expect(positionReads).toBeLessThanOrEqual(s.d.markets.length * (4 * 250 + 1));
  });

  it("indexes only the accounts a known factory made, and keeps the index in KEEPER KV", async () => {
    const { s, last } = crowded();
    const WALLET = acct(0xfa11e7);
    s.borrowLogs.push({ block: BigInt(s.d.deployedAtBlock) + 2_000n, id: marketOf(s, 'NVDA').id, onBehalf: WALLET });
    const kv = fakeKv();
    await run(s, { KEEPER: kv });
    const index = JSON.parse(kv.store.get('trims:borrowers:v1')!.value) as { accounts: Record<string, number> };
    expect(index.accounts).toEqual({ [lc(last)]: 8 });
  });

  it("doesn't count a page it couldn't read as visited", async () => {
    const s = fakeState(testDeployment());
    for (let i = 0; i < 750; i++) addAccount(s, acct(0x20000 + i));
    s.factories.get(lc(s.d.accounts!.factory))!.failPagesFrom = 500;
    const kv = fakeKv();
    await run(s, { KEEPER: kv });
    expect(JSON.parse(kv.store.get('trims:startPage:v1')?.value ?? 'null')).toBe(2);
  });
});
