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
    s.failMarket.add('syrupUSDG');
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toHaveLength(1);
    expect(errors.some((e) => e.includes('[trims] syrupUSDG snapshot failed'))).toBe(true);
  });

  it("leaves out a market whose oracle can't price it, and trims the others (2026-10-29 final F-01)", async () => {
    const s = inBand();
    s.revertPrice.add('syrupUSDG');
    const summary = await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toHaveLength(1);
    expect(summary.skipped).toContainEqual({ symbol: 'syrupUSDG', reason: 'no oracle price' });
  });

  it('trims nothing on a market whose price is paused', async () => {
    const s = inBand();
    s.checkOpenError.NVDA = 'PricePaused';
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toEqual([]);
  });

  it("trims nothing on a market whose open check can't be read: the price may be paused (2026-10-29 final F-11)", async () => {
    const s = inBand();
    s.failCheckOpen.add('NVDA');
    const summary = await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toEqual([]);
    expect(summary.skipped).toContainEqual({ symbol: 'NVDA', reason: 'price unknown' });
  });

  it('still trims when the open check reverts for another reason than a paused price (2026-10-29 final F-11)', async () => {
    const s = inBand();
    s.checkOpenError.NVDA = 'PoolBelowOracle';
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toHaveLength(1);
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
    expect(errors.some((e) => e.includes(`[trims] v${s.d.previousAccounts!.version} factory`) && e.includes('unreadable'))).toBe(true);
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
    // Four pages of every account, the one known borrower, and the keeper's own positions.
    expect(positionReads).toBeLessThanOrEqual(s.d.markets.length * (4 * 250 + 2));
  });

  it("indexes only the accounts a known factory made, and keeps the index in KEEPER KV", async () => {
    const { s, last } = crowded();
    const WALLET = acct(0xfa11e7);
    s.borrowLogs.push({ block: BigInt(s.d.deployedAtBlock) + 2_000n, id: marketOf(s, 'NVDA').id, onBehalf: WALLET });
    const kv = fakeKv();
    await run(s, { KEEPER: kv });
    const index = JSON.parse(kv.store.get('trims:borrowers:v1')!.value) as { accounts: Record<string, number> };
    expect(index.accounts).toEqual({ [lc(last)]: s.d.accounts!.version });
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

describe('USDG for the rate keeper, and the riskiest trims first (A:F-14, B:L-3)', () => {
  it('keeps TRIMS_USDG_RESERVE out of reach, and says the trim is short', async () => {
    const s = inBand();
    s.usdg.set(lc(KEEPER), 2_000n * 10n ** 6n);
    const summary = await run(s, { TRIMS_USDG_RESERVE: '1000' });
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toEqual([]);
    expect(summary).toMatchObject({ counts: { short: 1, trimmed: 0 }, keeperLoan: 2_000, reserveLoan: 1_000 });
  });

  it("keeps back what one run of the rate keeper's repays could need", async () => {
    const s = inBand();
    // The keeper owes 500,000 USDG on cbBTC, whose 10% of supply is 1,000,000: one run may repay 500,000.
    const cb = marketOf(s, 'cbBTC');
    s.positions.set(`${lc(cb.id)}:${lc(KEEPER)}`, [0n, 500_000n * 10n ** 6n * 10n ** 6n, 10n ** 10n]);
    s.usdg.set(lc(KEEPER), 501_000n * 10n ** 6n);
    const summary = await run(s, { RATE_TARGETS: '{"cbBTC":0.05}' });
    expect(summary).toMatchObject({ reserveLoan: 500_000, counts: { short: 1 } });
    expect(sends(s).filter((t) => t.fn === 'preLiquidate')).toEqual([]);
  });

  it('trims the position closest to liquidation first when USDG runs short', async () => {
    const s = fakeState(testDeployment());
    const far = '0xfa00000000000000000000000000000000000001' as Address;
    const near = '0xee00000000000000000000000000000000000002' as Address;
    for (const [a, ltv] of [[far, 7_500n], [near, 7_680n]] as const) {
      addAccount(s, a);
      setPosition(s, 'NVDA', a, 100n * 10n ** 18n, ltv);
      allowTrims(s, 'NVDA', a);
    }
    s.usdg.set(lc(KEEPER), 3_000n * 10n ** 6n);
    const summary = await run(s);
    expect(sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => lc(t.args[0] as string))).toEqual([lc(near)]);
    expect(summary.actions.find((a) => a.action === 'short')?.account.toLowerCase()).toBe(far.slice(0, 10));
  });
});

describe("each run's summary, in KEEPER KV and to the operator (B:L-2)", () => {
  /** The fake chain, plus Telegram's sendMessage, whose texts it collects. */
  function withTelegram(s: FakeState) {
    const texts: string[] = [];
    const chain = fakeFetch(s, { [PRIMARY]: {} });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://api.telegram.org/')) return chain(input, init);
      texts.push(JSON.parse(String(init?.body)).text);
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    });
    return texts;
  }
  const OPS = { KEEPER_ALERT_CHAT: '-1001234', TELEGRAM_BOT_TOKEN: '123:abc', TESTNET_RPC_URL: PRIMARY };

  it('keeps counts, balances, borrowers, pages, factories and markets left out', async () => {
    const s = inBand();
    s.failMarket.add('syrupUSDG');
    const kv = fakeKv();
    await run(s, { KEEPER: kv });
    const saved = JSON.parse(kv.store.get('trims:summary:v1')!.value);
    expect(saved).toMatchObject({
      counts: { trimmed: 1, short: 0, failed: 0, synced: 0 },
      keeperLoan: 1_000_000,
      keeperEth: 0.01,
      borrowers: 1,
      pages: { read: 1, total: 1 },
      skipped: [{ symbol: 'syrupUSDG', reason: 'snapshot failed' }],
    });
    // Every factory trims read, newest first, as the file has them: current and previous, then older ones from v5.
    const trimmed = [s.d.accounts!, s.d.previousAccounts!, ...s.d.olderAccounts.filter((a) => a.version >= 5)];
    expect(saved.factories).toEqual(trimmed.map((a, i) => ({ version: a.version, accounts: i === 0 ? 1 : 0 })));
    expect(saved.factories.map((f: { version: number }) => f.version)).toEqual(expect.arrayContaining([5, 6, 7, 7.1, 8, 9, 10]));
    expect(saved.factories.map((f: { version: number }) => f.version)).not.toContain(4);
  });

  it('tells the operator about a short trim, a previous factory with no accounts and a failed snapshot, once an hour', async () => {
    const s = inBand();
    s.usdg.set(lc(KEEPER), 100n * 10n ** 6n);
    s.failMarket.add('MSTR');
    s.revertPrice.add('cbBTC');
    const texts = withTelegram(s);
    const kv = fakeKv();
    await runTrims({ KEEPER_PK, ...OPS, KEEPER: asKv(kv) } as never, { deployment: s.d });
    expect(texts).toEqual([
      expect.stringContaining('1 trim short of USDG'),
      expect.stringContaining(`previous factory (v${s.d.previousAccounts!.version}) lists no accounts`),
      expect.stringContaining("couldn't read MSTR"),
      'No oracle price on cbBTC: no trims there.',
    ]);
    await runTrims({ KEEPER_PK, ...OPS, KEEPER: asKv(kv) } as never, { deployment: s.d });
    expect(texts).toHaveLength(4);
  });

  it('tells the operator when the keeper runs low on ETH', async () => {
    const s = inBand();
    s.eth.set(lc(KEEPER), 10n ** 15n);
    const texts = withTelegram(s);
    await runTrims({ KEEPER_PK, ...OPS, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(texts).toContainEqual(expect.stringContaining('Keeper ETH is low: 0.001 ETH'));
  });
});

describe('trims kept in step with the listing (B:L-4)', () => {
  it("syncs an account inside the band that hasn't authorized the trim contract, then trims it", async () => {
    const s = fakeState(testDeployment());
    addAccount(s, A);
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 7_550n);
    const kv = fakeKv();
    const first = await run(s, { KEEPER: kv });
    expect(sends(s).map((t) => `${t.fn} ${t.to}`)).toEqual([`syncTrims ${lc(A)}`]);
    expect(first.counts.synced).toBe(1);
    s.sent.length = 0;
    await run(s, { KEEPER: kv });
    expect(sends(s).map((t) => t.fn)).toEqual(['approve', 'preLiquidate']);
  });

  it("doesn't sync an account that switched trims off", async () => {
    const s = fakeState(testDeployment());
    addAccount(s, A);
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 7_550n);
    s.trimsOff.add(`${lc(A)}:${lc(marketOf(s, 'NVDA').id)}`);
    await run(s);
    expect(sends(s)).toEqual([]);
  });

  it('syncs a borrower still authorizing a trim contract its factory no longer lists', async () => {
    const s = inBand();
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 5_000n);
    s.factories.get(lc(s.d.accounts!.factory))!.trimmerFor = { NVDA: '0x0000000000000000000000000000000000000000' };
    await run(s);
    expect(sends(s).map((t) => `${t.fn} ${t.to}`)).toEqual([`syncTrims ${lc(A)}`]);
  });

  it('syncs a borrower outside the band still authorizing the contract its factory listed before a retune', async () => {
    const s = fakeState(testDeployment());
    const OLD = acct(0x01d);
    const nvda = marketOf(s, 'NVDA').id;
    addAccount(s, A);
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 5_000n);
    s.authorized.add(`${lc(A)}:${lc(OLD)}`);
    s.trimmer.set(`${lc(A)}:${lc(nvda)}`, OLD);
    // Another borrower never authorized any: nothing to take back, and trims reach it once it is in the band.
    const B = acct(0xb2);
    addAccount(s, B);
    setPosition(s, 'NVDA', B, 100n * 10n ** 18n, 5_000n);
    const kv = fakeKv();
    await run(s, { KEEPER: kv });
    expect(sends(s).map((t) => `${t.fn} ${t.to}`)).toEqual([`syncTrims ${lc(A)}`]);
    expect(s.trimmer.get(`${lc(A)}:${lc(nvda)}`)).toBe(marketOf(s, 'NVDA').preLiquidation);
    expect(s.authorized.has(`${lc(A)}:${lc(OLD)}`)).toBe(false);
    s.sent.length = 0;
    await run(s, { KEEPER: kv });
    expect(sends(s)).toEqual([]);
  });
});

describe("a vault short of idle USDG (A:H625, 10-19:DOS-3)", () => {
  it('redeems what the vault can pay now, and keeps the rest for later runs', async () => {
    const s = inBand();
    s.vaultShares = 100n * 10n ** 6n;
    s.maxRedeem = 60n * 10n ** 6n;
    await run(s);
    const redeem = sends(s).find((t) => t.fn === 'redeem')!;
    expect(redeem.args).toEqual([60n * 10n ** 6n, KEEPER, KEEPER]);
  });

  it('sends nothing when the vault can pay nothing', async () => {
    const s = inBand();
    s.vaultShares = 100n * 10n ** 6n;
    s.maxRedeem = 0n;
    await run(s);
    expect(sends(s).filter((t) => t.fn === 'redeem')).toEqual([]);
  });
});

describe('syncs that would change something (B:L-4)', () => {
  it("doesn't ask an older account to sync when its own factory lists another trim contract", async () => {
    const s = fakeState(testDeployment());
    const A71 = acct(0xa71);
    addAccount(s, A71, 'previous');
    setPosition(s, 'NVDA', A71, 100n * 10n ** 18n, 7_550n);
    s.factories.get(lc(s.d.previousAccounts!.factory))!.trimmerFor = { NVDA: acct(0x01d) };
    await run(s);
    expect(sends(s)).toEqual([]);
  });
});

describe('the saved summary stays small (B:L-2)', () => {
  it('keeps the first 50 actions and counts them all', async () => {
    const s = fakeState(testDeployment());
    for (let i = 0; i < 60; i++) {
      const a = acct(0x40000 + i);
      addAccount(s, a);
      setPosition(s, 'NVDA', a, 100n * 10n ** 18n, 7_550n);
      allowTrims(s, 'NVDA', a);
    }
    s.usdg.set(lc(KEEPER), 0n);
    const summary = await run(s);
    expect(summary.counts.short).toBe(60);
    expect(summary.actions).toHaveLength(50);
  });
});

/** The fake chain, except that no transaction ever gets a receipt (a slow chain). */
function withoutReceipts(s: FakeState) {
  const inner = fakeFetch(s, { [PRIMARY]: {} });
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body));
    if (!Array.isArray(body) && (body.method === 'eth_getTransactionReceipt' || body.method === 'eth_getTransactionByHash')) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return inner(input, init);
  };
}

describe("the minute's deadline (A:H624)", () => {
  const runBy = async (s: FakeState, deadline: number) => {
    vi.stubGlobal('fetch', withoutReceipts(s));
    await runTrims({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d, deadline });
  };

  it("waits for an approval's and a redeem's receipts no longer than the deadline", { timeout: 60_000 }, async () => {
    const s = inBand();
    s.vaultShares = 100n * 10n ** 6n;
    s.maxRedeem = 100n * 10n ** 6n;
    const deadline = Date.now() + 3_000;
    await runBy(s, deadline);
    expect(sends(s).map((t) => t.fn)).toEqual(['approve', 'redeem']);
    expect(Date.now() - deadline).toBeLessThan(1_500);
  });

  it("waits for the trims' receipts no longer than the deadline", { timeout: 60_000 }, async () => {
    const s = inBand();
    s.allowance.set(`${lc(KEEPER)}:${lc(marketOf(s, 'NVDA').preLiquidation!)}`, 10n ** 12n);
    const deadline = Date.now() + 2_000;
    await runBy(s, deadline);
    expect(sends(s).map((t) => t.fn)).toEqual(['preLiquidate']);
    expect(Date.now() - deadline).toBeLessThan(1_500);
  });
});
