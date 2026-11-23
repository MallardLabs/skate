import { robinhoodTestnet } from 'viem/chains';
import { decodeFunctionData, multicall3Abi, numberToHex, toFunctionSelector, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { BASE_SEPOLIA, ROBINHOOD_TESTNET, type KeeperChain } from '../src/keeper/chains';
import { runTrims, trimsReserve } from '../src/trims/run';
import { asKv, fakeKv, type FakeKv } from './fake-kv';
import { acct, addAccount, allowTrims, fakeFetch, fakeState, KEEPER, KEEPER_PK, marketOf, PRIMARY, sends, setPosition, testDeployment, type FakeState } from './keeper-fake-chain';

// 2026-10-24 audit #26 and #27: the USDG the trims leave for the rate keeper. A keeper debt that couldn't be read must
// not shrink it, and USDG a trim still pending from an earlier run may pull must not be spent again.

const lc = (a: string) => a.toLowerCase();
const FAKE_BASE: KeeperChain = { ...BASE_SEPOLIA, chain: robinhoodTestnet, readUrls: () => [PRIMARY], signingUrl: () => PRIMARY, signingUrls: () => [PRIMARY] };
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const SELECTOR = { market: toFunctionSelector('function market(bytes32 id)'), position: toFunctionSelector('function position(bytes32 id, address user)') };
const usdg = (n: number) => BigInt(n) * 10n ** 6n;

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
const B = acct(0xb1);

/** A v9 account inside NVDA's trim band (75.5% LTV; trims start at 74%), trims on. Its trim repays about 1,700 USDG. */
function inBand(): FakeState {
  const s = fakeState(testDeployment());
  addAccount(s, A);
  setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 7_550n);
  allowTrims(s, 'NVDA', A);
  return s;
}

/** Another, closer to liquidation, on MSTR (61.5% of a 62.5% LLTV): its trim repays about 1,850 USDG. */
function addRiskier(s: FakeState): void {
  addAccount(s, B);
  setPosition(s, 'MSTR', B, 50n * 10n ** 18n, 6_150n);
  allowTrims(s, 'MSTR', B);
}

const json = (id: number, result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200, headers: { 'content-type': 'application/json' } });

const trimsOf = (s: FakeState) => sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => lc(t.args[0] as string));

describe("a keeper debt that can't be read (2026-10-24 #26)", () => {
  /** The fake chain, except that the one aggregate3 read whose every call is `fn` (the keeper's own reads) fails whole. */
  function failingAggregate(s: FakeState, fn: 'market' | 'position') {
    const inner = fakeFetch(s, { [PRIMARY]: {} });
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body));
      const [call] = body.params ?? [];
      if (body.method === 'eth_call' && lc(call?.to ?? '') === MULTICALL3) {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data as Hex });
        const calls = args[0] as readonly { callData: Hex }[];
        const ours = calls.every((c) => c.callData.startsWith(SELECTOR[fn]) && (fn === 'market' || c.callData.endsWith(lc(KEEPER).slice(2))));
        if (ours) return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'header not found' } }), { status: 200 });
      }
      return inner(input, init);
    };
  }

  /** The keeper owes 500,000 USDG on cbBTC, whose 10% of supply is 1,000,000: one rate run may repay 500,000. */
  function owing(s: FakeState) {
    s.positions.set(`${lc(marketOf(s, 'cbBTC').id)}:${lc(KEEPER)}`, [0n, usdg(500_000) * 10n ** 6n, 10n ** 10n]);
    s.usdg.set(lc(KEEPER), usdg(501_000));
  }

  it.each(['market', 'position'] as const)('keeps all USDG back when the %s read of the keeper fails', async (fn) => {
    const s = inBand();
    owing(s);
    vi.stubGlobal('fetch', failingAggregate(s, fn));
    const summary = await runTrims({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, RATE_TARGETS: '{"cbBTC":0.05}', KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(trimsOf(s)).toEqual([]);
    expect(summary).toMatchObject({ counts: { short: 1, trimmed: 0 }, keeperLoan: 501_000, reserveLoan: 501_000 });
    expect(summary.actions[0]).toMatchObject({ action: 'short', reason: 'rate reserve unreadable' });
  });

  it('reads the reserve as before when every read succeeds (control)', async () => {
    const s = inBand();
    owing(s);
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const summary = await runTrims({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, RATE_TARGETS: '{"cbBTC":0.05}', KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(summary).toMatchObject({ reserveLoan: 500_000, counts: { short: 1 } });
  });

  it('minds only the markets the rate keeper targets', () => {
    const env = { RATE_TARGETS: '{"cbBTC":0.05}' };
    const cbBTC = { key: 'cbBTC', keeperDebt: usdg(500_000), supply: usdg(10_000_000) };
    expect(trimsReserve(env, { markets: [cbBTC, { key: 'NVDA', keeperDebt: null, supply: 0n }] })).toBe(usdg(500_000));
    expect(trimsReserve(env, { markets: [{ ...cbBTC, keeperDebt: null, supply: 0n }] })).toBeNull();
    expect(trimsReserve({ ...env, TRIMS_USDG_RESERVE: '1000' }, { markets: [{ ...cbBTC, keeperDebt: null, supply: 0n }] })).toBe(usdg(1_000));
  });

  it("keeps back for a market by its key, never for another on the same collateral, and for a mirrored market's repays", () => {
    const nvda = { key: 'NVDA', keeperDebt: usdg(300_000), supply: usdg(10_000_000) };
    const galaxy = { key: 'NVDA-galaxy', keeperDebt: usdg(80_000), supply: usdg(93_000) };
    const thesis = { key: 'NVDA-thesis', keeperDebt: null, supply: 0n };
    // NVDA's target is NVDA's alone: the curated markets on NVDA add nothing, and Thesis's unread debt doesn't matter.
    expect(trimsReserve({ RATE_TARGETS: '{"NVDA":0.063}' }, { markets: [nvda, galaxy, thesis] })).toBe(usdg(300_000));
    // A mirrored market keeps back what one run could repay there: its debt, or a tenth of its supply.
    const mirrors = { RATE_TARGETS: '{"NVDA":0.063}', RATE_MIRRORS: JSON.stringify({ 'NVDA-galaxy': `0x${'f5'.repeat(32)}` }) };
    expect(trimsReserve(mirrors, { markets: [nvda, galaxy, thesis] })).toBe(usdg(300_000) + usdg(9_300));
    // An unread debt on a mirrored market keeps everything back.
    expect(trimsReserve(mirrors, { markets: [nvda, { ...galaxy, keeperDebt: null }] })).toBeNull();
  });
});

describe('USDG a pending trim may still pull (2026-10-24 #27)', { timeout: 60_000 }, () => {
  /**
   * The fake chain, with every preLiquidate left pending while `hold` is set: no receipt, the mined nonce behind the
   * pending one, and the USDG it would pull still in the keeper's balance (the fake never moves USDG for a trim).
   */
  function pendingTrims(s: FakeState) {
    const inner = fakeFetch(s, { [PRIMARY]: {} });
    const ctl = { hold: true, pending: new Set<string>() };
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body));
      if ((body.method === 'eth_getTransactionReceipt' || body.method === 'eth_getTransactionByHash') && ctl.pending.has(body.params[0])) return json(body.id, null);
      if (body.method === 'eth_getTransactionCount' && body.params[1] === 'latest') {
        return json(body.id, numberToHex((s.nonces.get(lc(KEEPER)) ?? 0) - ctl.pending.size));
      }
      const before = s.sent.length;
      const res = await inner(input, init);
      if (ctl.hold) for (const t of s.sent.slice(before)) if (t.fn === 'preLiquidate') ctl.pending.add(t.hash);
      return res;
    });
    return ctl;
  }

  const runOn = (s: FakeState, kv: FakeKv, env: Record<string, string>, chain: KeeperChain = ROBINHOOD_TESTNET) =>
    runTrims({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, ...env, KEEPER: asKv(kv) } as never, { deployment: s.d, chain, deadline: Date.now() + 3_000 });

  it("doesn't spend again what a trim whose receipt didn't come may still pull", async () => {
    // 2,000 USDG past a 5,000 reserve: enough for one trim, not two.
    const s = inBand();
    s.usdg.set(lc(KEEPER), usdg(7_000));
    pendingTrims(s);
    const kv = fakeKv();
    const first = await runOn(s, kv, { TRIMS_USDG_RESERVE: '5000' });
    expect(trimsOf(s)).toEqual([lc(A)]);
    expect(first.actions[0]).toMatchObject({ action: 'failed', reason: expect.stringContaining('no receipt yet') });
    // Next minute the trim is still pending: the balance still holds what it will pull.
    addRiskier(s);
    const second = await runOn(s, kv, { TRIMS_USDG_RESERVE: '5000' });
    expect(trimsOf(s)).toEqual([lc(A)]);
    expect(second).toMatchObject({ counts: { short: 2, trimmed: 0 }, keeperLoan: 7_000, reserveLoan: 5_000 });
  });

  it("doesn't hold back what's left of an approval once nothing is pending (control)", async () => {
    const s = inBand();
    s.usdg.set(lc(KEEPER), usdg(7_000));
    const ctl = pendingTrims(s);
    ctl.hold = false;
    const kv = fakeKv();
    await runOn(s, kv, { TRIMS_USDG_RESERVE: '5000' });
    // The trim mined; the keeper is topped up to where it was. Most of the approval was used, but not all.
    s.allowance.set(`${lc(KEEPER)}:${lc(marketOf(s, 'NVDA').preLiquidation!)}`, usdg(1));
    addRiskier(s);
    await runOn(s, kv, { TRIMS_USDG_RESERVE: '5000' });
    expect(trimsOf(s)).toEqual([lc(A), lc(B)]);
  });

  it('on Base Sepolia, mints for the next trim what the pending one will take', async () => {
    // Enough USDC for one trim, nothing kept back (no rate keeper there).
    const s = inBand();
    s.usdg.set(lc(KEEPER), usdg(2_000));
    pendingTrims(s);
    const kv = fakeKv();
    await runOn(s, kv, {}, FAKE_BASE);
    expect(sends(s).map((t) => t.fn)).toEqual(['approve', 'preLiquidate']);
    addRiskier(s);
    await runOn(s, kv, {}, FAKE_BASE);
    const mint = sends(s).find((t) => t.fn === 'mint');
    // Both trims (about 1,700 and 1,850) are covered by what the keeper holds past the pending one's approval, plus the mint.
    expect(mint).toBeDefined();
    expect(mint!.args[1] as bigint).toBeGreaterThan(usdg(3_000));
    expect(trimsOf(s)).toEqual([lc(A), lc(B), lc(A)]);
  });
});
