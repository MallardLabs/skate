import { afterEach, describe, expect, it, vi } from 'vitest';
import { accrue } from '@skate/sdk';
import { signingClient } from '../src/keeper/chain';
import { readRates } from '../src/rates/chain';
import { RATE_LIMITS, rampUtilization, rateTargets, targetFor } from '../src/rates/config';
import {
  apyToRate,
  curve,
  decideRateMove,
  IRM,
  irmError,
  irmRates,
  rateToApy,
  utilizationFor,
  type RateInput,
} from '../src/rates/decide';
import { formatRates, runRates, usdgAfter } from '../src/rates/run';
import { fakeFetch, fakeState, KEEPER, PRIMARY, testDeployment } from './keeper-fake-chain';

const YEAR = 365 * 24 * 60 * 60;
const apr = (x: number) => x / YEAR;
const USDG = 1_000_000n;
const SUPPLY = 5_000_000n * USDG;

/** A market at `u` utilization with `rateAtTargetApr`, and a keeper with plenty of room both ways. */
function market(u: number, rateAtTargetApr: number, targetApy: number, over: Partial<RateInput> = {}): RateInput {
  const borrow = (SUPPLY * BigInt(Math.round(u * 1e6))) / 1_000_000n;
  return {
    targetApy,
    rateAtTarget: apr(rateAtTargetApr),
    supply: SUPPLY,
    borrow,
    keeperDebt: borrow,
    keeperCapacity: 50_000_000n * USDG,
    keeperUsdg: borrow,
    ...over,
  };
}

describe('AdaptiveCurveIrm math', () => {
  it('normalizes utilization around the 90% target', () => {
    expect(irmError(0)).toBe(-1);
    expect(irmError(0.45)).toBeCloseTo(-0.5);
    expect(irmError(0.9)).toBe(0);
    expect(irmError(0.95)).toBeCloseTo(0.5);
    expect(irmError(1)).toBeCloseTo(1);
  });

  it('charges a quarter of the rate at target when idle and four times it when fully used', () => {
    const r = apr(0.04);
    expect(curve(r, -1)).toBeCloseTo(r / 4);
    expect(curve(r, 0)).toBe(r);
    expect(curve(r, 1)).toBeCloseTo(4 * r);
    expect(curve(r, 0.5)).toBeCloseTo(2.5 * r);
  });

  it('starts at 4% and adapts at 50/year x error, within 0.1%..200%', () => {
    expect(irmRates(0, 0.7, 1_000).rateAtTarget).toBe(IRM.initialRateAtTarget);
    // A full year-fiftieth at 100% utilization multiplies the rate at target by e.
    expect(irmRates(apr(0.04), 1, YEAR / 50).rateAtTarget * YEAR).toBeCloseTo(0.04 * Math.E, 10);
    expect(irmRates(apr(0.04), -1, YEAR / 50).rateAtTarget * YEAR).toBeCloseTo(0.04 / Math.E, 10);
    expect(irmRates(apr(1.9), 1, YEAR).rateAtTarget).toBe(IRM.maxRateAtTarget);
    expect(irmRates(apr(0.002), -1, YEAR).rateAtTarget).toBe(IRM.minRateAtTarget);
    // No time, no drift.
    expect(irmRates(apr(0.05), 1, 0)).toEqual({ rateAtTarget: apr(0.05), avgRate: 4 * apr(0.05) });
  });

  it('inverts the curve: the utilization that gives a rate', () => {
    const r = apr(0.04);
    expect(utilizationFor(r, r)).toBe(0.9);
    expect(utilizationFor(r, 4 * r)).toBe(1);
    expect(utilizationFor(r, r / 4)).toBeCloseTo(0);
    expect(utilizationFor(r, 10 * r)).toBe(1);
    expect(utilizationFor(r, r / 10)).toBe(0);
    for (const target of [0.01, 0.03, 0.055, 0.09, 0.15]) {
      const rate = apr(target);
      expect(curve(r, irmError(utilizationFor(r, rate)))).toBeCloseTo(rate, 15);
    }
  });

  it('converts APY and per-second rates both ways', () => {
    expect(rateToApy(apyToRate(0.055))).toBeCloseTo(0.055, 12);
    expect(rateToApy(apr(0.04))).toBeCloseTo(Math.expm1(0.04), 12);
  });
});

describe('decideRateMove', () => {
  it('holds a market on target at 90%', () => {
    const d = decideRateMove(market(0.9, Math.log1p(0.055), 0.055));
    expect(d).toMatchObject({ action: 'hold', amount: 0n, reason: 'on target' });
    expect(d.borrowApy).toBeCloseTo(0.055, 6);
    expect(d.targetUtilization).toBeCloseTo(0.9, 6);
  });

  it('holds inside the tolerance band', () => {
    // 4% APR at 90% is 4.08% APY: within 0.1 points of 4.1%.
    expect(decideRateMove(market(0.9, 0.04, 0.041)).action).toBe('hold');
    expect(decideRateMove(market(0.9, 0.04, 0.0425)).action).toBe('borrow');
  });

  it('below target: borrows utilization above 90%, putting the APY on target at once', () => {
    // The IRM's launch state: 4% rate at target, 90% utilization. Target 5.5%.
    const d = decideRateMove(market(0.9, 0.04, 0.055));
    expect(d.action).toBe('borrow');
    expect(d.reason).toBe('below target (4.08% < 5.50%)');
    const u = 0.9 + 0.1 * ((Math.log1p(0.055) / 0.04 - 1) / 3);
    expect(d.targetUtilization).toBeCloseTo(u, 9);
    expect(Number(d.amount) / Number(SUPPLY)).toBeCloseTo(u - 0.9, 6);
    expect(d.expectedApy).toBeCloseTo(0.055, 5);
  });

  it('above target: repays utilization below 90%, so the rate at target decays', () => {
    const d = decideRateMove(market(0.9, 0.058, 0.055));
    expect(d.action).toBe('repay');
    expect(d.reason).toBe('above target (5.97% > 5.50%)');
    expect(d.targetUtilization).toBeLessThan(0.9);
    expect(d.expectedApy).toBeCloseTo(0.055, 5);
  });

  it('moves at most 10% of supply per run', () => {
    // Just after SetupRateKeeper hands the background borrow over: utilization ~0.
    const d = decideRateMove(market(0, 0.04, 0.055, { keeperDebt: 0n, keeperUsdg: 0n }));
    expect(d).toMatchObject({ action: 'borrow', amount: SUPPLY / 10n });
    const r = decideRateMove(market(0.9, 2, 0.055));
    expect(r).toMatchObject({ action: 'repay', amount: SUPPLY / 10n });
  });

  it('never borrows past the 95% utilization cap', () => {
    // 1% rate at target can't reach 9% under 100%: aim for the cap instead and let the rate at target climb.
    const d = decideRateMove(market(0.93, 0.01, 0.09));
    expect(d.targetUtilization).toBe(RATE_LIMITS.maxUtilization);
    expect(d.action).toBe('borrow');
    expect(Number(d.amount) / Number(SUPPLY)).toBeCloseTo(0.02, 6);
    expect(decideRateMove(market(0.95, 0.01, 0.09))).toMatchObject({
      action: 'hold',
      reason: 'below target, at the 95.00% utilization cap',
    });
  });

  it('frees liquidity when users push utilization past the cap, even below target', () => {
    const d = decideRateMove(market(0.99, 0.005, 0.09));
    expect(d.borrowApy).toBeLessThan(0.09);
    expect(d).toMatchObject({ action: 'repay', reason: 'over the 95.00% utilization cap' });
    expect(Number(d.amount) / Number(SUPPLY)).toBeCloseTo(0.04, 6);
  });

  it('repays no more than its debt or its USDG', () => {
    const lowDebt = decideRateMove(market(0.95, 0.06, 0.055, { keeperDebt: 1_000n * USDG }));
    expect(lowDebt).toMatchObject({ action: 'repay', amount: 1_000n * USDG });
    const lowCash = decideRateMove(market(0.95, 0.06, 0.055, { keeperUsdg: 2_000n * USDG }));
    expect(lowCash).toMatchObject({ action: 'repay', amount: 2_000n * USDG });
  });

  it("holds, saying why, when it can't move", () => {
    expect(decideRateMove(market(0.95, 0.06, 0.055, { keeperDebt: 0n })).reason).toBe(
      'above target, but the keeper has no debt left to repay',
    );
    expect(decideRateMove(market(0.95, 0.06, 0.055, { keeperUsdg: 0n })).reason).toBe(
      'above target, but the keeper has no USDG to repay with',
    );
    expect(decideRateMove(market(0.5, 0.04, 0.055, { keeperCapacity: 0n })).reason).toBe(
      'below target, but the keeper has no borrow capacity (run SetupRateKeeper)',
    );
    expect(decideRateMove(market(0.5, 0.04, 0.055, { supply: 0n, borrow: 0n })).reason).toBe('market has no supply');
  });

  describe('with a ramp (RATE_RAMP_UTILIZATION)', () => {
    it('holds the ramp level while the rate at target is well under its goal', () => {
      const d = decideRateMove({ ...market(0.9, 0.04, 0.049), rampUtilization: 0.92 });
      expect(d).toMatchObject({ action: 'borrow', reason: 'ramping at 92.00% until the rate at target reaches 4.90%' });
      expect(d.targetUtilization).toBe(0.92);
      expect(Number(d.amount) / Number(SUPPLY)).toBeCloseTo(0.02, 6);
      // The price of speed: borrowers pay 1.6x the rate at target meanwhile.
      expect(d.expectedApy).toBeCloseTo(Math.expm1(0.04 * 1.6), 5);
      expect(decideRateMove({ ...market(0.921, 0.04, 0.049), rampUtilization: 0.92 })).toMatchObject({ action: 'hold' });
    });

    it('stops ramping within 0.5% of the goal and settles on the target APY', () => {
      const near = Math.log1p(0.049) * 0.997;
      const d = decideRateMove({ ...market(0.92, near, 0.049), rampUtilization: 0.92 });
      expect(d.action).toBe('repay');
      expect(d.expectedApy).toBeCloseTo(0.049, 5);
    });

    it('reads RATE_RAMP_UTILIZATION within (90%, 95%]', () => {
      expect(rampUtilization({})).toBeNull();
      expect(rampUtilization({ RATE_RAMP_UTILIZATION: '0.92' })).toBe(0.92);
      for (const bad of ['', '0.9', '0.96', 'x']) expect(rampUtilization({ RATE_RAMP_UTILIZATION: bad })).toBeNull();
    });
  });

  it('borrows only up to its own LTV capacity', () => {
    expect(decideRateMove(market(0.5, 0.04, 0.055, { keeperCapacity: 12_345n * USDG }))).toMatchObject({
      action: 'borrow',
      amount: 12_345n * USDG,
    });
  });

  it('converges: the APY lands on target within minutes, the IRM settles at 90% within weeks', () => {
    // Simulate the IRM and a keeper run every minute (then every 10 minutes once settled), from a just-handed-over
    // market: 4% rate at target, ~0% utilization, target 5.5%.
    const target = 0.055;
    let rateAtTarget = apr(0.04);
    let borrow = 0n;
    let t = 0;
    const run = () => {
      const d = decideRateMove({
        targetApy: target,
        rateAtTarget,
        supply: SUPPLY,
        borrow,
        keeperDebt: borrow,
        keeperCapacity: 50_000_000n * USDG,
        keeperUsdg: borrow,
      });
      if (d.action === 'borrow') borrow += d.amount;
      if (d.action === 'repay') borrow -= d.amount;
      return d;
    };
    const wait = (seconds: number) => {
      const u = Number(borrow) / Number(SUPPLY);
      rateAtTarget = irmRates(rateAtTarget, irmError(u), seconds).rateAtTarget;
      t += seconds;
    };
    const apyNow = () => rateToApy(curve(rateAtTarget, irmError(Number(borrow) / Number(SUPPLY))));

    for (let i = 0; i < 10; i++) {
      run();
      wait(60);
    }
    expect(Math.abs(apyNow() - target)).toBeLessThanOrEqual(RATE_LIMITS.tolerance);

    while (t < 60 * 86_400) {
      run();
      wait(600);
      expect(Math.abs(apyNow() - target)).toBeLessThanOrEqual(RATE_LIMITS.tolerance + 1e-4);
    }
    expect(rateToApy(rateAtTarget)).toBeCloseTo(target, 2);
    expect(Number(borrow) / Number(SUPPLY)).toBeCloseTo(0.9, 2);
  });
});

describe('RATE_TARGETS', () => {
  it('is off when unset or empty', () => {
    expect(rateTargets({})).toBeNull();
    expect(rateTargets({ RATE_TARGETS: '  ' })).toBeNull();
  });

  it('parses symbol → APY, matching symbols case-insensitively', () => {
    const t = rateTargets({ RATE_TARGETS: '{"cbBTC":0.055,"NVDA":0.07,"syrupUSDG":0.04}' })!;
    expect(targetFor(t, 'cbBTC')).toBe(0.055);
    expect(targetFor(t, 'SYRUPUSDG')).toBe(0.04);
    expect(targetFor(t, 'MSTR')).toBeNull();
  });

  it('rejects malformed values loudly', () => {
    expect(() => rateTargets({ RATE_TARGETS: '{cbBTC:0.05}' })).toThrow('not valid JSON');
    expect(() => rateTargets({ RATE_TARGETS: '[0.05]' })).toThrow('JSON object');
    expect(() => rateTargets({ RATE_TARGETS: '{"cbBTC":5.5,"NVDA":"0.07","MSTR":0.09}' })).toThrow('(cbBTC, NVDA)');
  });
});

describe('runRates', () => {
  const quiet = () => vi.spyOn(console, 'log').mockImplementation(() => {});

  it('is off without RATE_TARGETS, touching no RPC', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const log = quiet();
    const s = await runRates({ KEEPER_PK: '0x' + '11'.repeat(32) });
    expect(s).toMatchObject({ keeper: null, error: 'RATE_TARGETS not set; rate keeper off', moves: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    log.mockRestore();
  });

  it('reports bad targets, a missing key and a missing deployment without touching RPC', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    quiet();
    expect((await runRates({ RATE_TARGETS: 'nope' })).error).toBe('RATE_TARGETS is not valid JSON');
    expect((await runRates({ RATE_TARGETS: '{"cbBTC":0.05}' })).error).toContain('KEEPER_PK');
    const s = await runRates({ RATE_TARGETS: '{"cbBTC":0.05}', KEEPER_PK: '0x' + '11'.repeat(32) }, { deployment: null });
    expect(s.error).toContain('no testnet deployment');
    expect(s.keeper).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('logs each move', () => {
    const line = formatRates({
      startedAt: 0,
      durationMs: 9,
      keeper: '0xabc',
      moves: [
        { market: 'cbBTC', action: 'borrow', amount: 62_500, txHash: '0xdef', borrowApy: 0.0408, expectedApy: 0.055 },
        { market: 'NVDA', action: 'hold', reason: 'on target', borrowApy: 0.07 },
        { market: 'MSTR', action: 'failed', error: 'boom' },
      ],
    });
    expect(line).toBe(
      '[rates] 0xabc 9ms: cbBTC borrow 62500 USDG 4.08% → 5.50% 0xdef | NVDA hold at 7.00% (on target) | MSTR FAILED (boom)',
    );
  });
});

describe('readRates with a market that fails (B:L-30)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves that market out and reads the rest', async () => {
    const s = fakeState(testDeployment());
    s.revertPrice.add('MSTR');
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const snap = await readRates(signingClient({ TESTNET_RPC_URL: PRIMARY }), s.d, { cbBTC: 0.05, MSTR: 0.07 }, KEEPER);
    expect(snap.markets.map((m) => m.market.symbol)).toEqual(s.d.markets.map((m) => m.symbol).filter((x) => x !== 'MSTR'));
    expect(snap.failed).toEqual(['MSTR']);
  });
});

describe('interest as Morpho books it (2026-10-29 D-10)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("accrues a market's totals with Morpho's Taylor series, not a float expm1", async () => {
    const s = fakeState(testDeployment());
    s.marketAge = 365n * 86_400n; // a year since the market was last touched
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const snap = await readRates(signingClient({ TESTNET_RPC_URL: PRIMARY }), s.d, { cbBTC: 0.05 }, KEEPER);
    const m = snap.markets.find((x) => x.market.symbol === 'cbBTC')!;
    const stored = { totalSupplyAssets: 10n ** 13n, totalSupplyShares: 10n ** 19n, totalBorrowAssets: 10n ** 12n, totalBorrowShares: 10n ** 18n, lastUpdate: s.now - s.marketAge, fee: 0n };
    const { avgRate } = irmRates(1_268_391_679 / 1e18, irmError(0.1), Number(s.marketAge));
    const booked = accrue(stored, BigInt(Math.round(avgRate * 1e18)), s.now);
    expect(m.borrow).toBe(booked.totalBorrowAssets);
    expect(m.supply).toBe(booked.totalSupplyAssets);
  });
});

describe("what a run's repays leave (2026-10-29 D-11)", () => {
  it('counts a repay by shares at the most it could have taken', () => {
    expect(usdgAfter(10_000n, 'borrow', 500n)).toBe(10_500n);
    expect(usdgAfter(10_000n, 'repay', 500n)).toBe(9_500n);
    // All of a 5,000 debt by shares: up to 5,005 by the time it lands.
    expect(usdgAfter(10_000n, 'repay', 5_000n, 5_000n)).toBe(4_995n);
    expect(usdgAfter(100n, 'repay', 5_000n, 5_000n)).toBe(0n);
  });
});
