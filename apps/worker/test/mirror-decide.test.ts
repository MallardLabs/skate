import { describe, expect, it } from 'vitest';
import { decideFeed, decidePosition, rateDiffers, tolerance } from '../src/mirror/decide';

const USDC = 1_000_000n;
const LLTV = 625_000_000_000_000_000n;

describe('decideFeed', () => {
  it('copies a newer mainnet round with its publish time', () => {
    expect(decideFeed({ answer: 21_500_000_000n, updatedAt: 1_000n, decimals: 8 }, { answer: 21_400_000_000n, updatedAt: 900n, decimals: 8 }, 1_100n)).toEqual({
      update: true,
      answer: 21_500_000_000n,
      publishedAt: 1_000n,
    });
  });

  it('leaves the feed alone until mainnet publishes past it (a frozen weekend stays frozen)', () => {
    expect(decideFeed({ answer: 1n, updatedAt: 900n, decimals: 8 }, { answer: 1n, updatedAt: 950n, decimals: 8 }, 2_000n).update).toBe(false);
  });

  it('never stamps past the testnet block', () => {
    const d = decideFeed({ answer: 100n, updatedAt: 1_200n, decimals: 8 }, { answer: 100n, updatedAt: 900n, decimals: 8 }, 1_100n);
    expect(d).toEqual({ update: true, answer: 100n, publishedAt: 1_100n });
  });

  it("refuses a round whose decimals aren't the testnet feed's (2026-10-29 T-04)", () => {
    // 18-decimal mainnet answer into an 8-decimal mock feed with no round yet: off by 1e10, and nothing else catches it.
    const d = decideFeed({ answer: 230n * 10n ** 18n, updatedAt: 1_000n, decimals: 18 }, { answer: 0n, updatedAt: 0n, decimals: 8 }, 1_100n);
    expect(d).toEqual({ update: false, reason: 'decimals mismatch (mainnet 18, testnet 8)' });
  });

  it('refuses a move over 25% as a bad read', () => {
    expect(decideFeed({ answer: 130n, updatedAt: 1_000n, decimals: 8 }, { answer: 100n, updatedAt: 900n, decimals: 8 }, 1_100n).update).toBe(false);
    expect(decideFeed({ answer: 124n, updatedAt: 1_000n, decimals: 8 }, { answer: 100n, updatedAt: 900n, decimals: 8 }, 1_100n).update).toBe(true);
  });
});

describe('rateDiffers', () => {
  const fivePct = 1_585_489_599n; // ~5% APR per second, WAD
  it('ignores sub-1% drift', () => expect(rateDiffers(fivePct, fivePct + fivePct / 200n)).toBe(false));
  it('acts on a real move', () => expect(rateDiffers(fivePct, fivePct / 2n)).toBe(true));
  it('acts when the testnet has no rate yet', () => expect(rateDiffers(fivePct, 0n)).toBe(true));
});

describe('decidePosition', () => {
  const base = {
    collateralValue: 1_000_000n * USDC,
    lltv: LLTV,
  };

  it('supplies and borrows mainnet totals on a fresh market', () => {
    const p = decidePosition({
      ...base,
      mainnet: { supply: 5_824n * USDC, borrow: 851n * USDC },
      testnet: { supply: 0n, borrow: 0n },
      keeper: { supply: 0n, borrow: 0n },
    });
    expect(p.supply).toBe(5_824n * USDC);
    expect(p.borrow).toBe(851n * USDC);
    expect(p.collateralValue).toBe(0n);
  });

  it("keeps mainnet's borrow: testers borrow on top, out of what mainnet has free", () => {
    const p = decidePosition({
      ...base,
      mainnet: { supply: 5_824n * USDC, borrow: 851n * USDC },
      testnet: { supply: 5_824n * USDC, borrow: 851n * USDC + 500n * USDC },
      keeper: { supply: 5_824n * USDC, borrow: 851n * USDC },
    });
    expect(p.target.borrow).toBe(851n * USDC);
    expect(p.borrow).toBe(0n);
  });

  it('repays everything when mainnet repays everything', () => {
    const p = decidePosition({
      ...base,
      mainnet: { supply: 5_000n * USDC, borrow: 0n },
      testnet: { supply: 5_000n * USDC, borrow: 2_000n * USDC },
      keeper: { supply: 5_000n * USDC, borrow: 800n * USDC },
    });
    expect(p.target.borrow).toBe(0n);
    expect(p.borrow).toBe(-800n * USDC);
    expect(p.repayAll).toBe(true);
  });

  it('follows mainnet supply down, as far as liquidity allows', () => {
    const p = decidePosition({
      ...base,
      mainnet: { supply: 1_000n * USDC, borrow: 0n },
      testnet: { supply: 10_000n * USDC, borrow: 9_500n * USDC },
      keeper: { supply: 10_000n * USDC, borrow: 0n },
    });
    // Testers borrow 9,500 of the keeper's 10,000: only 500 can come out.
    expect(p.supply).toBe(-500n * USDC);
  });

  it('caps a borrow at the liquidity testers left', () => {
    const p = decidePosition({
      ...base,
      mainnet: { supply: 1_000n * USDC, borrow: 900n * USDC },
      testnet: { supply: 1_000n * USDC, borrow: 600n * USDC },
      keeper: { supply: 1_000n * USDC, borrow: 0n },
    });
    // Testers borrow 600 of the 1,000: only 400 of mainnet's 900 fits until they repay.
    expect(p.target.borrow).toBe(900n * USDC);
    expect(p.borrow).toBe(400n * USDC);
  });

  it('adds collateral before borrowing past half the way to liquidation', () => {
    const p = decidePosition({
      collateralValue: 1_000n * USDC,
      lltv: LLTV,
      mainnet: { supply: 2_000n * USDC, borrow: 1_000n * USDC },
      testnet: { supply: 2_000n * USDC, borrow: 0n },
      keeper: { supply: 2_000n * USDC, borrow: 0n },
    });
    // 1,000 borrowed at 25% of LLTV needs 1,000 / (0.625 × 0.25) = 6,400 of collateral value.
    expect(p.borrow).toBe(1_000n * USDC);
    expect(p.collateralValue).toBe(5_400n * USDC);
  });

  it('leaves small drift alone', () => {
    const p = decidePosition({
      ...base,
      mainnet: { supply: 5_824n * USDC + 5n * USDC, borrow: 851n * USDC + 2n * USDC },
      testnet: { supply: 5_824n * USDC, borrow: 851n * USDC },
      keeper: { supply: 5_824n * USDC, borrow: 851n * USDC },
    });
    expect(p.supply).toBe(0n);
    expect(p.borrow).toBe(0n);
  });

  it('tolerance is 10 USDC or 0.5%', () => {
    expect(tolerance(100n * USDC)).toBe(10n * USDC);
    expect(tolerance(1_000_000n * USDC)).toBe(5_000n * USDC);
  });
});

describe("the gap the mirror leaves alone, in the loan token's units (2026-10-29 D-07)", () => {
  it('is 10 whole tokens at the loan token\'s decimals', () => {
    const e18 = 10n ** 18n;
    const input = {
      mainnet: { supply: 100n * e18, borrow: 0n },
      testnet: { supply: 95n * e18, borrow: 0n },
      keeper: { supply: 95n * e18, borrow: 0n },
      collateralValue: 0n,
      lltv: 86n * 10n ** 16n,
    };
    // 5 tokens short of 100: inside 10 tokens at 18 decimals, left alone; the 6-decimal default would supply it.
    expect(decidePosition({ ...input, loanDecimals: 18 }).supply).toBe(0n);
    expect(tolerance(100n * e18, 18)).toBe(10n * e18);
    expect(tolerance(100n * 10n ** 6n)).toBe(10n * 10n ** 6n);
  });
});
