import { accountFactoryAbi, oracleAmountOut, TRIM_LINE_MARGIN, type MarketSnapshot } from '@skate/sdk';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeErrorResult, zeroAddress, type Address, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { BACKOFF_S, ltvCeiling, runChunks, WAIT_BACKOFF_S, type Backoff } from '../src/chunks/run';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { BASE_SEPOLIA, ROBINHOOD_TESTNET, type KeeperChain } from '../src/keeper/chains';
import { robinhoodTestnet } from 'viem/chains';
import { asKv, fakeKv } from './fake-kv';
import {
  acct,
  addAccount,
  addOrder,
  fakeFetch,
  fakeState,
  KEEPER,
  KEEPER_PK,
  marketOf,
  PRIMARY,
  sends,
  setPosition,
  testDeployment,
  THIRD,
  type FakeState,
  Revert,
} from './keeper-fake-chain';

const lc = (a: string) => a.toLowerCase();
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
const B = acct(0xb2);

/** The fake chain with its clock at the worker's: the sequencer gate leaves out a head timed ahead of it. */
function chainNow(d = testDeployment()): FakeState {
  const s = fakeState(d);
  s.now = BigInt(Math.floor(Date.now() / 1000));
  return s;
}

/** A v`version` account with 100 NVDA at 40% LTV and a due NVDA order (the current factory unless `which` says). */
function withOrder(o: { version?: number; which?: 'current' | 'previous' } = {}): FakeState {
  const s = chainNow(testDeployment({ current: o.version }));
  addAccount(s, A, o.which ?? 'current');
  setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 4_000n);
  addOrder(s, A, 'NVDA');
  return s;
}

async function run(s: FakeState, env: Record<string, unknown> = {}, opts: { deadline?: number } = {}) {
  vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
  const kv = (env.KEEPER as ReturnType<typeof fakeKv> | undefined) ?? fakeKv();
  const actions = await runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, ...env, KEEPER: asKv(kv) } as never, { deployment: s.d, ...opts });
  return { actions, kv };
}

const fills = (s: FakeState) => sends(s).filter((t) => t.fn === 'fillChunk');
const backoffOf = (kv: ReturnType<typeof fakeKv>): Backoff => JSON.parse(kv.store.get('chunks:backoff:v2')?.value ?? '{}');

describe('what the chunk keeper sends to (A:H634, B:L-32)', () => {
  it("sends nothing to an address the factory doesn't know as its account", async () => {
    const s = withOrder();
    const STRANGER = acct(0x5ca7);
    s.accountVersion.set(lc(STRANGER), 8);
    s.factories.get(lc(s.d.accounts!.factory))!.withOrders.push(STRANGER);
    s.orders.set(lc(STRANGER), [{ id: marketOf(s, 'NVDA').id, order: { ...s.orders.get(lc(A))![0]!.order, deadline: Number(s.now) - 10 } }]);
    await run(s);
    expect(sends(s).some((t) => t.to === lc(STRANGER))).toBe(false);
    expect(errors.some((e) => e.includes('not one of its accounts'))).toBe(true);
  });

  it('ends an order on a delisted market with a leg that can buy nothing', async () => {
    const s = withOrder();
    s.checkOpenError.NVDA = 'MarketNotListed';
    await run(s);
    const [fill] = fills(s);
    expect(fill!.args[2]).toEqual({ target: zeroAddress, spender: zeroAddress, prefund: false, data: '0x' });
  });
});

describe("the fill's price (B:L-33)", () => {
  it('refuses a quote far under the oracle, even inside the order limit', async () => {
    const s = withOrder();
    s.orders.get(lc(A))![0]!.order.maxOracleDeviationBps = 200;
    s.quote = (m, amountIn) => (((amountIn * 10n ** 36n) / s.prices[m.symbol]!) * 9_850n) / 10_000n;
    const { actions } = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'quote far under the oracle' })]);
  });

  it('never takes less than the oracle less the pool fee, the recovery gate and the slippage', async () => {
    const s = withOrder();
    s.quote = (m, amountIn) => (((amountIn * 10n ** 36n) / s.prices[m.symbol]!) * 9_960n) / 10_000n;
    await run(s);
    const [fill] = fills(s);
    const swapIn = 1_998n * 10n ** 6n;
    const fair = oracleAmountOut(swapIn, s.prices.NVDA!, 'buyCollateral');
    // NVDA's pool takes 5 bps; recovery 15 and slippage 30 more.
    expect(fill!.args[1]).toBeGreaterThanOrEqual((fair * 9_950n) / 10_000n);
  });
});

describe('fills stop short of the trim line (B:L-5)', () => {
  it('waits rather than fill past where trims start, though under the order ceiling', async () => {
    const s = chainNow();
    addAccount(s, A);
    // 72.5% now; the chunk takes it past the 74% trim line, under the order's 76.5% and the 77% LLTV.
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 7_250n);
    addOrder(s, A, 'NVDA', { maxLtv: 765n * 10n ** 15n, loanLeft: 0n, borrowLeft: 6_000n * 10n ** 6n });
    const { actions } = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'over the LTV ceiling' })]);
  });
});

describe("the factory's trim line margin (2026-10-29 S-08)", () => {
  it('keeps a fill TRIM_LINE_MARGIN under where trims start, as the factory does', () => {
    const s = chainNow();
    const market = marketOf(s, 'NVDA');
    const preLltv = market.params.lltv - 3n * 10n ** 16n;
    const snap = { market, trims: { address: market.preLiquidation, preLltv } } as unknown as MarketSnapshot;
    expect(ltvCeiling(snap, { maxLtv: 0n })).toBe(preLltv - TRIM_LINE_MARGIN);
    // An order ceiling inside the margin is lowered too; one under it stands.
    expect(ltvCeiling(snap, { maxLtv: preLltv - TRIM_LINE_MARGIN / 2n })).toBe(preLltv - TRIM_LINE_MARGIN);
    expect(ltvCeiling(snap, { maxLtv: preLltv - 2n * TRIM_LINE_MARGIN })).toBe(preLltv - 2n * TRIM_LINE_MARGIN);
  });
});

describe('an unreadable market (A:H626)', () => {
  it("waits without a failure's backoff", async () => {
    const s = withOrder();
    s.failMarket.add('NVDA');
    const { actions, kv } = await run(s);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'market unreadable' })]);
    const entry = Object.values(backoffOf(kv))[0];
    expect(entry === undefined || entry.until - Number(s.now) < BACKOFF_S).toBe(true);
  });

  it("waits on a market whose oracle can't price it, and still ends an order that ends (2026-10-29 final F-01)", async () => {
    const s = withOrder();
    s.revertPrice.add('NVDA');
    const { actions, kv } = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'no oracle price' })]);
    expect(backoffOf(kv)).toEqual({});
    // Delisted meanwhile: the fill would end it, which needs no price.
    s.checkOpenError.NVDA = 'MarketNotListed';
    await run(s);
    expect((fills(s)[0]!.args[2] as { target: Address }).target).toBe(zeroAddress);
  });
});

describe('orders on older accounts (A:H630)', () => {
  it("ends a past-deadline order in a previous version's account", async () => {
    const s = withOrder({ which: 'previous' });
    s.orders.get(lc(A))![0]!.order.deadline = Number(s.now) - 10;
    await run(s);
    expect(sends(s).map((t) => `${t.fn} ${t.to}`)).toEqual([`expireOrder ${lc(A)}`]);
  });

  it('fills none there', async () => {
    const s = withOrder({ which: 'previous' });
    await run(s);
    expect(sends(s)).toEqual([]);
  });
});

describe('reading the order set (A:H631)', () => {
  it('reads it a page at a time, under the budget', async () => {
    const s = chainNow();
    for (let i = 0; i < 1_000; i++) {
      const a = acct(0x30000 + i);
      addAccount(s, a);
      s.factories.get(lc(s.d.accounts!.factory))!.withOrders.push(a);
    }
    await run(s, {}, { deadline: Date.now() });
    expect(s.calls.filter((c) => c.fn === 'accountsWithOrdersPage').length).toBeLessThanOrEqual(1);
  });
});

describe('sharing fills fairly (B:L-9, A:H627, A:H632)', () => {
  it('fills one chunk per account a run', async () => {
    const s = withOrder();
    setPosition(s, 'MSTR', A, 100n * 10n ** 18n, 4_000n);
    addOrder(s, A, 'MSTR');
    const { actions } = await run(s);
    expect(fills(s)).toHaveLength(1);
    expect(actions).toContainEqual(expect.objectContaining({ action: 'waiting', reason: 'one fill per account a run' }));
  });

  it('fills the order that has waited longest first', async () => {
    const s = withOrder();
    addAccount(s, B);
    setPosition(s, 'NVDA', B, 100n * 10n ** 18n, 4_000n);
    addOrder(s, B, 'NVDA', { lastFill: Number(s.now) - 600 });
    await run(s);
    expect(fills(s).map((t) => t.to)).toEqual([lc(B), lc(A)]);
  });
});

describe("the keeper's ETH (B:L-34, A:NV-06)", () => {
  it('stops fills and expiries below the floor, so feeds and trims keep their gas', async () => {
    const s = withOrder();
    s.eth.set(lc(KEEPER), 4n * 10n ** 14n);
    await run(s);
    expect(sends(s)).toEqual([]);
    expect(errors.some((e) => e.includes('ETH'))).toBe(true);
  });
});

describe('account v9 (v9-support)', () => {
  it("ends an order once a trim took collateral the order's last fill left", async () => {
    const s = withOrder({ version: 9 });
    s.orders.get(lc(A))![0]!.order.collateralAfter = 120n * 10n ** 18n;
    await run(s);
    const [fill] = fills(s);
    expect((fill!.args[2] as { target: Address }).target).toBe(zeroAddress);
  });

  it('fills as usual while the collateral is all there', async () => {
    const s = withOrder({ version: 9 });
    s.orders.get(lc(A))![0]!.order.collateralAfter = 100n * 10n ** 18n;
    await run(s);
    const [fill] = fills(s);
    expect((fill!.args[2] as { target: Address }).target).not.toBe(zeroAddress);
  });

  it("doesn't fill a stock market while the factory says its session is closed", async () => {
    const s = withOrder({ version: 9 });
    s.factories.get(lc(s.d.accounts!.factory))!.sessionClosed = true;
    addAccount(s, B);
    setPosition(s, 'cbBTC', B, 10n ** 8n, 4_000n);
    addOrder(s, B, 'cbBTC');
    const { actions } = await run(s);
    expect(fills(s).map((t) => t.to)).toEqual([lc(B)]);
    expect(actions.find((x) => x.symbol === 'NVDA')).toMatchObject({ action: 'waiting', reason: 'market closed' });
  });
});

describe('the holiday calendar on v10 and v11 (2026-10-29 final F-11, F-20)', () => {
  it("tells the operator when it runs out soon or can't be read, from v10 on", async () => {
    for (const version of [10, 11]) {
      errors = [];
      const s = withOrder({ version });
      s.factories.get(lc(s.d.accounts!.factory))!.calendarEnd = s.now + 86_400n;
      await run(s);
      expect(errors.filter((e) => e.startsWith('[ops]'))).toEqual([expect.stringContaining('The holiday calendar runs out on')]);
      errors = [];
      s.factories.get(lc(s.d.accounts!.factory))!.calendarEnd = null;
      await run(s);
      expect(errors.filter((e) => e.startsWith('[ops]'))).toEqual(["[ops] Can't read when the holiday calendar runs out. Check calendarEnd."]);
    }
    // v9 has no calendar.
    errors = [];
    await run(withOrder({ version: 9 }));
    expect(errors.filter((e) => e.startsWith('[ops]'))).toEqual([]);
  });
});

describe('a fee rise scheduled before the fill lands (2026-10-29 final D-02, N-3)', () => {
  /** A due NVDA order on a `version` account whose cap allows 100 bps, with a rise to 50 bps `due` by the fill's deadline (null: none). */
  const withRise = (version: number, due: boolean | null) => {
    const s = withOrder({ version });
    // Fake orders lock the fee at placement (10 bps); the cap is raised to 100 here.
    s.orders.get(lc(A))![0]!.order.feeBps = 100;
    if (due !== null) s.nextFee.NVDA = { bps: 50, from: Number(s.now) + (due ? 120 : 3_600) };
    return s;
  };

  it("sizes a v11 fill on the order's own fee, whether or not a rise is due (round 3)", async () => {
    const minOut = async (due: boolean | null, feeBps = 100) => {
      const s = withRise(11, due);
      s.orders.get(lc(A))![0]!.order.feeBps = feeBps;
      const { actions } = await run(s);
      expect(actions).not.toContainEqual(expect.objectContaining({ reason: 'fee rise due' }));
      return fills(s)[0]!.args[1] as bigint;
    };
    const [none, later, due] = [await minOut(null), await minOut(false), await minOut(true)];
    expect(later).toBe(none);
    expect(due).toBe(none);
    // 2,000 USDG put in: 1,980 swapped at the order's 100 bps, though 10 is in force, against 1,998 on an order
    // placed at 10. The floor comes down with it.
    expect(Number(none) / Number(await minOut(null, 10))).toBeCloseTo(1_980 / 1_998, 6);
  });

  it('holds a v10 fill until the rise is in force, with no backoff, and fills it on today\'s fee otherwise', async () => {
    const s = withRise(10, true);
    const { actions, kv } = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ symbol: 'NVDA', action: 'waiting', reason: 'fee rise due' })]);
    expect(backoffOf(kv)).toEqual({});
    // A rise due after the deadline doesn't hold it, and it isn't sized on it.
    const [later, none] = [withRise(10, false), withRise(10, null)];
    await run(later);
    await run(none);
    expect(fills(later)[0]!.args[1]).toBe(fills(none)[0]!.args[1]);
  });
});

describe("an unread guard holds the fill (2026-10-29 final F-06)", () => {
  it("doesn't fill a market whose guard couldn't be read, and fills the others", async () => {
    const s = withOrder({ version: 10 });
    s.failGuard.add('NVDA');
    addAccount(s, B);
    setPosition(s, 'cbBTC', B, 10n ** 8n, 4_000n);
    addOrder(s, B, 'cbBTC');
    const { actions, kv } = await run(s);
    expect(fills(s).map((t) => t.to)).toEqual([lc(B)]);
    expect(actions.find((x) => x.symbol === 'NVDA')).toMatchObject({ action: 'waiting', reason: 'guard unknown' });
    expect(backoffOf(kv)).toEqual({});
  });
});

describe("Base's stock feeds stop on Friday evening, before the factory's session closes (2026-10-29 T-01)", () => {
  /** Base Sepolia's settings, on the fake chain (which answers as chain 46630). */
  const FAKE_BASE: KeeperChain = { ...BASE_SEPOLIA, chain: robinhoodTestnet, readUrls: () => [PRIMARY], signingUrl: () => PRIMARY, signingUrls: () => [PRIMARY] };
  /** A v9 account with a due NVDA (stock) order and a due cbBTC order in another, at `iso` (UTC). */
  async function fridayRun(chain: KeeperChain, iso: string) {
    const ms = Date.parse(iso);
    vi.spyOn(Date, 'now').mockImplementation(() => ms);
    const s = withOrder({ version: 9 }); // its clock at the worker's
    addAccount(s, B);
    setPosition(s, 'cbBTC', B, 10n ** 8n, 4_000n);
    addOrder(s, B, 'cbBTC');
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const actions = await runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { chain, deployment: s.d });
    return { s, actions };
  }

  it('holds stock fills on Base from Friday 20:00 UTC, while the factory still counts the session open', async () => {
    const { s, actions } = await fridayRun(FAKE_BASE, '2026-10-30T21:00:00Z');
    expect(fills(s).map((t) => t.to)).toEqual([lc(B)]);
    expect(actions.find((x) => x.symbol === 'NVDA')).toMatchObject({ action: 'waiting', reason: 'feeds stopped for the weekend' });
  });

  it('fills them on Base before then, and on Robinhood Chain, whose feeds run to the close', async () => {
    expect(fills((await fridayRun(FAKE_BASE, '2026-10-30T19:59:00Z')).s)).toHaveLength(2);
    expect(fills((await fridayRun(ROBINHOOD_TESTNET, '2026-10-30T21:00:00Z')).s)).toHaveLength(2);
  });
});

describe('contracts v11: a replaced pool ends an order, and SessionClosed is a wait (2026-10-29)', () => {
  it("ends an order whose market's guard moved to another pool, once, without quoting it", async () => {
    const s = withOrder({ version: 11 });
    s.factories.get(lc(s.d.accounts!.factory))!.poolReplaced = new Set(['NVDA']);
    const { actions } = await run(s);
    const [fill] = fills(s);
    expect(fills(s)).toHaveLength(1);
    expect((fill!.args[2] as { target: Address }).target).toBe(zeroAddress);
    expect(actions).toEqual([expect.objectContaining({ action: 'expired', reason: 'pool replaced' })]);
  });

  it("fills as usual on v11 while the pool is the order's, and asks v10 (which has no checkFill) nothing", async () => {
    for (const version of [11, 10]) {
      const s = withOrder({ version });
      await run(s);
      expect((fills(s)[0]!.args[2] as { target: Address }).target).not.toBe(zeroAddress);
      expect(s.calls.some((c) => c.fn === 'checkFill')).toBe(version === 11);
    }
  });

  it('waits, without a failure, when the session closes between its read and the fill', async () => {
    const s = withOrder({ version: 11 });
    const gas = s.gas;
    s.gas = (to, fn, args) => {
      if (fn === 'fillChunk') throw new Revert(encodeErrorResult({ abi: accountFactoryAbi, errorName: 'SessionClosed' }));
      return gas(to, fn, args);
    };
    const { actions, kv } = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'market closed' })]);
    const [entry] = Object.values(backoffOf(kv));
    expect(entry!.until - Number(s.now)).toBeLessThanOrEqual(WAIT_BACKOFF_S);
  });
});

describe('a fill key of its own (B:I-9)', () => {
  const FILL_PK = `0x${'22'.repeat(32)}` as Hex;
  const FILLER = privateKeyToAccount(FILL_PK).address;

  it('fills with KEEPER_FILL_PK when the factory names it its keeper', async () => {
    const s = withOrder();
    s.factories.get(lc(s.d.accounts!.factory))!.keeper = FILLER;
    s.eth.set(lc(FILLER), 10n ** 16n);
    await run(s, { KEEPER_FILL_PK: FILL_PK });
    expect(s.sent.filter((t) => t.fn === 'fillChunk').map((t) => lc(t.from))).toEqual([lc(FILLER)]);
  });

  it("fills nothing with a key the factory doesn't name", async () => {
    const s = withOrder();
    s.eth.set(lc(FILLER), 10n ** 16n);
    await run(s, { KEEPER_FILL_PK: FILL_PK });
    expect(fills(s)).toEqual([]);
    expect(errors.some((e) => e.includes("isn't the factory's keeper"))).toBe(true);
  });
});

describe('a nonce the chain refuses (B:L-29)', () => {
  it('waits for the next run instead of backing off as a failure', async () => {
    // "Too high" twice: tried again with a fresh nonce, refused again.
    const s = withOrder();
    s.refuseNonce = 2;
    s.refuseNonceAs = 'nonce too high';
    const { actions, kv } = await run(s);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'nonce refused' })]);
    expect(backoffOf(kv)).toEqual({});
  });

  it("doesn't send again after \"nonce too low\": it waits for the next run to read the order (2026-10-29 final N-9)", async () => {
    const s = withOrder();
    s.refuseNonce = 1;
    const { actions, kv } = await run(s);
    expect(fills(s)).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ action: 'waiting', reason: 'send unknown' })]);
    expect(backoffOf(kv)).toEqual({});
  });
});

describe('while the sequencer is down (B:L-28)', () => {
  it('still ends past-deadline orders, and fills none', async () => {
    const s = withOrder();
    addAccount(s, B);
    setPosition(s, 'NVDA', B, 100n * 10n ** 18n, 4_000n);
    // Every RPC's head is 15 minutes behind the clock.
    const behind = BigInt(Math.floor(Date.now() / 1000) - 900);
    addOrder(s, B, 'NVDA', { deadline: Number(behind) - 10 });
    s.orders.get(lc(A))![0]!.order.lastFill = Number(behind) - 120;
    s.orders.get(lc(A))![0]!.order.deadline = Number(behind) + 3_600;
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: { blockTimestamp: behind }, [THIRD]: { blockTimestamp: behind } }));
    await runChunks({ KEEPER_PK, TESTNET_RPC_URL: `${PRIMARY},${THIRD}`, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(sends(s).map((t) => `${t.fn} ${t.to}`)).toEqual([`expireOrder ${lc(B)}`]);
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
  it("waits for a fill's receipt no longer than the deadline, and a second at least", { timeout: 60_000 }, async () => {
    const s = withOrder();
    vi.stubGlobal('fetch', withoutReceipts(s));
    const deadline = Date.now() + 2_000;
    await runChunks({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d, deadline });
    expect(fills(s)).toHaveLength(1);
    expect(Date.now() - deadline).toBeLessThan(1_500);
  });
});
