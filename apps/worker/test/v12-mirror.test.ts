// The rate keeper's mirrored markets (RATE_MIRRORS): NVDA-galaxy and NVDA-thesis on Robinhood Chain testnet copy their
// mainnet markets' supply and borrow from the keeper's own position, so AdaptiveCurveIrm's rate follows mainnet's
// utilization. Mainnet values need two RPCs to agree and plausible bounds; the keeper mints only what it may.
import { robinhoodMainnetView } from '@skate/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { mirrorFor, rateMirrors } from '../src/rates/config';
import { mainnetTotals, readMainnetMarkets, type MainnetMarketRead } from '../src/rates/mirror';
import { runRates } from '../src/rates/run';
import { trimsReserve } from '../src/trims/run';
import {
  curatedDeployment,
  fakeFetch,
  fakeState,
  GALAXY_ID,
  KEEPER,
  KEEPER_PK,
  MAINNET,
  MAINNET_2,
  MAINNET_GALAXY_ID,
  MAINNET_THESIS_ID,
  marketOf,
  PRIMARY,
  sends,
  THESIS_ID,
  type FakeState,
} from './keeper-fake-chain';

const lc = (a: string) => a.toLowerCase();
const USDG = 10n ** 6n;
const WAD = 10n ** 18n;
const SHARES = 10n ** 6n;
/** Totals as Morpho stores them, shares at 1e6 per asset, booked at `at`. */
const totals = (supply: bigint, borrow: bigint, at: bigint) => [supply, supply * SHARES, borrow, borrow * SHARES, at, 0n] as const;
const galaxyMainnet = robinhoodMainnetView.markets.find((m) => m.key === 'NVDA-galaxy')!;
const thesisMainnet = robinhoodMainnetView.markets.find((m) => m.key === 'NVDA-thesis')!;

const MIRRORS = JSON.stringify({ 'NVDA-galaxy': MAINNET_GALAXY_ID, 'NVDA-thesis': MAINNET_THESIS_ID });
const env = (over: Record<string, string> = {}) => ({
  KEEPER_PK,
  TESTNET_RPC_URL: PRIMARY,
  MAINNET_RPC_URL: `${MAINNET},${MAINNET_2}`,
  RATE_TARGETS: '{"NVDA":0.063}',
  RATE_MIRRORS: MIRRORS,
  ...over,
});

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

/**
 * Mainnet: Galaxy's NVDA market at $93,202 supplied and $83,882 borrowed, Thesis's at $1 and nothing (2026-11-06).
 * Testnet: Galaxy with $1,000 a tester supplied, Thesis empty, the keeper with no position on either.
 */
function chain(): FakeState {
  const s = fakeState(curatedDeployment());
  s.totals.set(lc(MAINNET_GALAXY_ID), totals(93_202n * USDG, 83_882n * USDG, s.now));
  s.totals.set(lc(MAINNET_THESIS_ID), totals(1n * USDG, 0n, s.now));
  s.mainnetParams.set(lc(MAINNET_GALAXY_ID), galaxyMainnet.params);
  s.mainnetParams.set(lc(MAINNET_THESIS_ID), thesisMainnet.params);
  s.totals.set(lc(GALAXY_ID), totals(1_000n * USDG, 0n, s.now));
  s.totals.set(lc(THESIS_ID), totals(0n, 0n, s.now));
  return s;
}

const serve = (s: FakeState, liar?: Parameters<typeof fakeFetch>[1][string]['liar']) =>
  vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: liar ? { liar } : {} }));
const NVDA_TOKEN = () => curatedDeployment().markets.find((m) => m.symbol === 'NVDA')!.collateral.address;
/** What the run sent on one market (by LLTV), and its token mints and approvals. */
const on = (s: FakeState, lltv: bigint) => sends(s).filter((t) => (t.args[0] as { lltv?: bigint } | undefined)?.lltv === lltv).map((t) => t.fn);
const GALAXY_LLTV = 625n * 10n ** 15n;

describe('RATE_MIRRORS', () => {
  it('is none when unset, and names mainnet market ids by market key', () => {
    expect(rateMirrors({})).toEqual({});
    const m = rateMirrors({ RATE_MIRRORS: MIRRORS });
    expect(mirrorFor(m, 'NVDA-galaxy')).toBe(MAINNET_GALAXY_ID);
    expect(mirrorFor(m, 'nvda-thesis')).toBe(MAINNET_THESIS_ID);
    expect(mirrorFor(m, 'NVDA')).toBeNull();
  });

  it('rejects malformed values loudly', () => {
    expect(() => rateMirrors({ RATE_MIRRORS: '{nope' })).toThrow('not valid JSON');
    expect(() => rateMirrors({ RATE_MIRRORS: '["0x"]' })).toThrow('JSON object');
    expect(() => rateMirrors({ RATE_MIRRORS: '{"NVDA-galaxy":"0xf5ff"}' })).toThrow('(NVDA-galaxy)');
  });
});

describe("mainnet's totals", () => {
  const read = (over: Partial<MainnetMarketRead> = {}): MainnetMarketRead => ({
    stored: { totalSupplyAssets: 93_202n * USDG, totalSupplyShares: 1n, totalBorrowAssets: 83_882n * USDG, totalBorrowShares: 1n, lastUpdate: 100n, fee: 0n },
    rate: 10n ** 9n,
    loanToken: robinhoodMainnetView.usdg,
    lltv: GALAXY_LLTV,
    ...over,
  });
  const galaxy = () => marketOf(fakeState(curatedDeployment()), 'NVDA-galaxy');

  it('are brought to the testnet block, as both sides must compare at one time', () => {
    const t = mainnetTotals(read(), galaxy(), 100n + 86_400n) as { supply: bigint; borrow: bigint };
    expect(t.borrow).toBeGreaterThan(83_882n * USDG);
    expect(t.supply - 93_202n * USDG).toBe(t.borrow - 83_882n * USDG);
  });

  it('are refused past plausible bounds, and from a market that is not the one mirrored', () => {
    const m = galaxy();
    expect(mainnetTotals(undefined, m, 100n)).toBeInstanceOf(Error);
    expect((mainnetTotals(read({ lltv: 385n * 10n ** 15n }), m, 100n) as Error).message).toBe('LLTV 38.5% on mainnet, 62.5% here');
    expect((mainnetTotals(read({ loanToken: KEEPER }), m, 100n) as Error).message).toContain('another token');
    const over = read({ stored: { ...read().stored, totalBorrowAssets: 100_000n * USDG } });
    expect((mainnetTotals(over, m, 100n) as Error).message).toContain('borrow over its supply');
    const huge = read({ stored: { ...read().stored, totalSupplyAssets: 20_000_000n * USDG } });
    expect((mainnetTotals(huge, m, 100n) as Error).message).toContain('supply over');
    expect((mainnetTotals(read({ rate: 10n ** 12n }), m, 100n) as Error).message).toContain('implausible borrow rate');
  });

  it('count only where two RPCs read them alike at one block', async () => {
    const s = chain();
    serve(s);
    const agreed = await readMainnetMarkets([MAINNET, MAINNET_2], [MAINNET_GALAXY_ID]);
    expect(agreed.get(lc(MAINNET_GALAXY_ID))).toMatchObject({ lltv: GALAXY_LLTV, rate: 10n ** 9n });
    expect(s.calls.filter((c) => c.fn === 'market' && c.url === MAINNET)).toHaveLength(1);

    serve(s, (fn) => (fn === 'market' ? { value: totals(1_000_000n * USDG, 0n, s.now) } : undefined));
    const split = await readMainnetMarkets([MAINNET, MAINNET_2], [MAINNET_GALAXY_ID]);
    expect((split.get(lc(MAINNET_GALAXY_ID)) as Error).message).toBe('mainnet RPCs disagree');

    vi.stubGlobal('fetch', fakeFetch(s, { [MAINNET]: {}, [MAINNET_2]: { down: true } }));
    const alone = await readMainnetMarkets([MAINNET, MAINNET_2], [MAINNET_GALAXY_ID]);
    expect((alone.get(lc(MAINNET_GALAXY_ID)) as Error).message).toContain('2 must agree');
  });
});

describe('runRates on mirrored markets', () => {
  it("supplies what mainnet's lenders do beyond testers', and borrows what mainnet's borrowers do, minting where it may", async () => {
    const s = chain();
    s.minters.add(`${lc(NVDA_TOKEN())}:${lc(KEEPER)}`);
    serve(s);
    const summary = await runRates(env(), { deployment: s.d });
    const galaxy = summary.moves.filter((m) => m.market === 'NVDA-galaxy');
    expect(galaxy.map((m) => m.action)).toEqual(['supply', 'mint collateral', 'collateral', 'borrow']);
    expect(galaxy[0]).toMatchObject({ amount: 92_202, mirror: true });
    expect(galaxy[3]).toMatchObject({ amount: 83_882, mirror: true });
    expect(on(s, GALAXY_LLTV)).toEqual(['supply', 'supplyCollateral', 'borrow']);
    // Collateral for the borrow at a quarter of the way to liquidation: 83,882 / (62.5% x 25%) at $180, and 1% over.
    const collateral = sends(s).find((t) => t.fn === 'supplyCollateral')!.args[1] as bigint;
    expect(Number(collateral) / 1e18).toBeCloseTo((83_882 / 0.625 / 0.25 / 180) * 1.01, 0);
    // Thesis: $1 on mainnet is inside the gap the keeper leaves alone.
    expect(summary.moves.find((m) => m.market === 'NVDA-thesis')).toMatchObject({ action: 'hold', reason: 'in step with mainnet' });
    // NVDA (77%) is steered to its own target, as before.
    expect(summary.moves.some((m) => m.market === 'NVDA')).toBe(true);
  });

  it("says what it needs when it can't mint the collateral, and borrows nothing", async () => {
    const s = chain();
    serve(s);
    const summary = await runRates(env(), { deployment: s.d });
    expect(summary.moves.filter((m) => m.market === 'NVDA-galaxy')).toEqual([
      expect.objectContaining({ action: 'supply' }),
      { market: 'NVDA-galaxy', action: 'failed', error: 'keeper needs NVDA collateral: run SetupRateKeeper or make it a minter' },
    ]);
    expect(on(s, GALAXY_LLTV)).toEqual(['supply']);
  });

  it("borrows against the collateral SetupRateKeeper gave it, and repays when mainnet's borrowers do", async () => {
    const s = chain();
    // The keeper already stands in for mainnet: 92,202 supplied, 83,882 borrowed against 5,000 NVDA ($900k).
    s.totals.set(lc(GALAXY_ID), totals(93_202n * USDG, 83_882n * USDG, s.now));
    s.positions.set(`${lc(GALAXY_ID)}:${lc(KEEPER)}`, [92_202n * USDG * SHARES, 83_882n * USDG * SHARES, 5_000n * WAD]);
    serve(s);
    let summary = await runRates(env(), { deployment: s.d });
    expect(summary.moves.find((m) => m.market === 'NVDA-galaxy')).toMatchObject({ action: 'hold', reason: 'in step with mainnet' });
    expect(on(s, GALAXY_LLTV)).toEqual([]);

    // Mainnet's borrowers repay 33,882.
    s.totals.set(lc(MAINNET_GALAXY_ID), totals(93_202n * USDG, 50_000n * USDG, s.now));
    summary = await runRates(env(), { deployment: s.d });
    expect(summary.moves.filter((m) => m.market === 'NVDA-galaxy')).toEqual([expect.objectContaining({ action: 'repay', amount: 33_882, mirror: true })]);
    expect(on(s, GALAXY_LLTV)).toEqual(['repay']);
  });

  it("copies nothing the mainnet RPCs don't agree on", async () => {
    const s = chain();
    s.minters.add(`${lc(NVDA_TOKEN())}:${lc(KEEPER)}`);
    serve(s, (fn) => (fn === 'market' ? { value: totals(500_000n * USDG, 400_000n * USDG, s.now) } : undefined));
    const summary = await runRates(env(), { deployment: s.d });
    expect(summary.moves.filter((m) => m.market.startsWith('NVDA-'))).toEqual([
      { market: 'NVDA-galaxy', action: 'failed', error: 'mainnet: mainnet RPCs disagree' },
      { market: 'NVDA-thesis', action: 'failed', error: 'mainnet: mainnet RPCs disagree' },
    ]);
    expect(on(s, GALAXY_LLTV)).toEqual([]);
  });

  it('waits no longer than the minute allows for a mainnet RPC that hangs', async () => {
    const s = chain();
    const served = fakeFetch(s, { [PRIMARY]: {} });
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('https://mainnet') ? new Promise<Response>(() => {}) : served(input, init),
    );
    const started = Date.now();
    const summary = await runRates(env(), { deployment: s.d, deadline: Date.now() + 300 });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(summary.moves.filter((m) => m.market.startsWith('NVDA-')).every((m) => m.action === 'hold' || m.action === 'failed')).toBe(true);
    expect(on(s, GALAXY_LLTV)).toEqual([]);
  });

  it('gives a mirrored market no rate target, even one RATE_TARGETS names', async () => {
    const s = chain();
    serve(s);
    const summary = await runRates(env({ RATE_TARGETS: '{"NVDA":0.063,"NVDA-galaxy":0.5}' }), { deployment: s.d });
    expect(summary.moves.filter((m) => m.market === 'NVDA-galaxy').every((m) => !('expectedApy' in m))).toBe(true);
  });

  it('keeps back USDG for a mirrored market\'s repays from the trims', () => {
    const r = trimsReserve(env(), { markets: [{ key: 'NVDA-galaxy', keeperDebt: 83_882n * USDG, supply: 93_202n * USDG }] });
    expect(r).toBe(9_320_200_000n);
  });
});
