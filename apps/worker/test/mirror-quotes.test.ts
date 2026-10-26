import { describe, expect, it } from 'vitest';
import { fitQuote, quoteMoved, type Fills, type RouterQuote } from '../src/mirror/quotes';

const WAD = 10n ** 18n;
const SCALE = 10n ** 36n;
const USDC = 1_000_000n;

/** What SkateMirrorRouter would fill for `q`: the fills an aggregator quoting exactly that curve would return. */
function fillsFor(q: RouterQuote): Fills {
  const buy = (dollars: bigint) => {
    const amountIn = dollars * USDC;
    const cost = q.buySpread + q.buySlope * dollars;
    return { in: amountIn, out: (((amountIn * (WAD - cost)) / WAD) * SCALE) / q.mid };
  };
  const sell = (dollars: bigint) => {
    const amountIn = (dollars * USDC * SCALE) / q.mid;
    const value = (amountIn * q.mid) / SCALE;
    const cost = q.sellSpread + q.sellSlope * (value / USDC);
    return { in: amountIn, out: (value * (WAD - cost)) / WAD };
  };
  return { buySmall: buy(10_000n), buyLarge: buy(100_000n), sellSmall: sell(10_000n), sellLarge: sell(100_000n) };
}

describe('fitQuote', () => {
  // NVDAc at $215.68 (8 decimals against 6-decimal USDC): 2.1568 USDC units per collateral unit.
  const truth: RouterQuote = { mid: 21_568n * 10n ** 32n, buySpread: WAD / 2_000n, sellSpread: WAD / 1_000n, buySlope: 4n * 10n ** 10n, sellSlope: 5n * 10n ** 10n };

  it('recovers the curve an aggregator quotes', () => {
    const q = fitQuote(fillsFor(truth), USDC)!;
    const near = (a: bigint, b: bigint, bps: bigint) => expect((a > b ? a - b : b - a) * 10_000n <= b * bps).toBe(true);
    // The mid is the geometric mean of the small buy and sale, so it sits between their spreads.
    near(q.mid, truth.mid, 10n);
    near(q.buySlope, truth.buySlope, 300n);
    near(q.sellSlope, truth.sellSlope, 300n);
    expect(q.buySpread + q.sellSpread).toBeGreaterThan(truth.buySpread);
  });

  it('fits a cost that falls with size as a flat spread', () => {
    const f = fillsFor({ ...truth, buySlope: 0n, sellSlope: 0n });
    // Make the large buy cheaper than the small one.
    f.buyLarge = { in: f.buyLarge.in, out: (f.buyLarge.out * 1_001n) / 1_000n };
    expect(fitQuote(f, USDC)!.buySlope).toBe(0n);
  });

  it('refuses an empty fill', () => {
    const f = fillsFor(truth);
    f.sellLarge = { in: f.sellLarge.in, out: 0n };
    expect(fitQuote(f, USDC)).toBeNull();
  });
});

describe('quoteMoved', () => {
  const q: RouterQuote = { mid: SCALE, buySpread: WAD / 1_000n, sellSpread: WAD / 1_000n, buySlope: 1n, sellSlope: 1n };
  it('ignores a mid within 5 bps', () => expect(quoteMoved(q, { ...q, mid: (SCALE * 10_004n) / 10_000n })).toBe(false));
  it('acts on a mid move past 5 bps', () => expect(quoteMoved(q, { ...q, mid: (SCALE * 10_010n) / 10_000n })).toBe(true));
  it('acts on a spread change past 20%', () => expect(quoteMoved(q, { ...q, buySpread: WAD / 500n })).toBe(true));
});
