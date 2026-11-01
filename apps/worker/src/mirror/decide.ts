// Pure logic for the mirror keeper (unit-tested): what to copy from a mainnet Morpho market onto its testnet mirror.
// A mirror market (contracts/script/BaseMirror.sol) holds mainnet's supplied USDC and mainnet's borrowers' debt (the
// keeper's own position stands in for both), and charges mainnet's borrow rate. Testers borrow on top, as they would
// on mainnet: what they can borrow is what mainnet has free, less what other testers already took.

/** A feed round: answer, the time its source published it (unix seconds), and the feed's decimals. */
export interface Round {
  answer: bigint;
  updatedAt: bigint;
  decimals: number;
}

/** The most a feed may move in one copy before the keeper refuses it as a bad read (25%). */
export const MAX_FEED_MOVE_BPS = 2_500n;

export type FeedDecision =
  | { update: true; answer: bigint; publishedAt: bigint }
  | { update: false; reason: string };

/**
 * Copy mainnet's round when it is newer than the testnet feed's, stamped with mainnet's publish time (never past the
 * testnet block, which the mock feed would refuse), so the testnet feed goes stale exactly when mainnet's does. Never
 * into a feed with other decimals: the testnet oracle scales the answer by the mock's, and a first copy into an empty
 * feed has no earlier round for the 25% check (as keeper/decide.ts decideUpdate refuses it on Robinhood Chain).
 */
export function decideFeed(mainnet: Round, testnet: Round, blockTimestamp: bigint): FeedDecision {
  if (mainnet.decimals !== testnet.decimals) {
    return { update: false, reason: `decimals mismatch (mainnet ${mainnet.decimals}, testnet ${testnet.decimals})` };
  }
  if (mainnet.updatedAt <= testnet.updatedAt) return { update: false, reason: 'no newer mainnet round' };
  if (mainnet.answer <= 0n) return { update: false, reason: 'mainnet answer not positive' };
  if (testnet.answer > 0n) {
    const diff = mainnet.answer > testnet.answer ? mainnet.answer - testnet.answer : testnet.answer - mainnet.answer;
    if (diff * 10_000n > testnet.answer * MAX_FEED_MOVE_BPS) return { update: false, reason: 'move over 25%: set it by hand if real' };
  }
  const publishedAt = mainnet.updatedAt < blockTimestamp ? mainnet.updatedAt : blockTimestamp;
  if (publishedAt <= testnet.updatedAt) return { update: false, reason: 'testnet feed already as new' };
  return { update: true, answer: mainnet.answer, publishedAt };
}

/** A rate change worth a transaction: more than 1% of the rate, and more than ~0.003% a year. */
export function rateDiffers(mainnet: bigint, testnet: bigint): boolean {
  const diff = mainnet > testnet ? mainnet - testnet : testnet - mainnet;
  return diff > 1_000_000n && diff * 100n > mainnet;
}

/** Morpho totals, with interest accrued to now. */
export interface Totals {
  supply: bigint;
  borrow: bigint;
}

export interface PositionInput {
  mainnet: Totals;
  testnet: Totals;
  /** The keeper's own supply and borrow on the testnet market, accrued to now. */
  keeper: Totals;
  /** The keeper's collateral, valued in the loan token at the oracle. */
  collateralValue: bigint;
  /** The market's LLTV, WAD. */
  lltv: bigint;
  /** The loan token's decimals (6 when not given: USDC, USDG), for the gap the keeper leaves alone (2026-10-29 D-07). */
  loanDecimals?: number;
}

export interface PositionPlan {
  /** Loan token to supply (> 0) or withdraw (< 0) from the keeper's supply. */
  supply: bigint;
  /** Loan token to borrow (> 0) or repay (< 0) on the keeper's borrow. `repayAll` repays it all by shares. */
  borrow: bigint;
  repayAll: boolean;
  /** Collateral value (in the loan token) to add first, so the borrow keeps the keeper at a low LTV. */
  collateralValue: bigint;
  target: Totals;
}

/**
 * Below this the keeper leaves a gap alone: the larger of 10 whole loan tokens (10 USDC at `loanDecimals` 6) and 0.5%
 * of the target.
 */
export function tolerance(target: bigint, loanDecimals = 6): bigint {
  const pct = target / 200n;
  const floor = 10n * 10n ** BigInt(loanDecimals);
  return pct > floor ? pct : floor;
}

/** The keeper borrows at most this share of its collateral's value at LLTV (half the way to liquidation)... */
export const KEEPER_MAX_LTV_SHARE = 5_000n;
/** ...and tops its collateral up to twice that when it adds any. */
export const KEEPER_TOPUP_LTV_SHARE = 2_500n;

/**
 * What the keeper's own position should do: its supply makes up mainnet's supply less anyone else's, and its borrow is
 * mainnet's borrow, so testers' borrows come on top, out of what mainnet has free. Withdrawals and borrows are capped
 * by the market's liquidity after the other moves (testers holding what mainnet's borrowers would take wait for them).
 */
export function decidePosition(p: PositionInput): PositionPlan {
  const otherSupply = p.testnet.supply > p.keeper.supply ? p.testnet.supply - p.keeper.supply : 0n;
  const target: Totals = {
    supply: p.mainnet.supply > otherSupply ? p.mainnet.supply - otherSupply : 0n,
    borrow: p.mainnet.borrow,
  };
  const plan: PositionPlan = { supply: 0n, borrow: 0n, repayAll: false, collateralValue: 0n, target };

  let supply = p.testnet.supply;
  let borrow = p.testnet.borrow;
  if (p.keeper.supply + tolerance(target.supply, p.loanDecimals) < target.supply) {
    plan.supply = target.supply - p.keeper.supply;
    supply += plan.supply;
  }
  if (p.keeper.borrow > target.borrow + tolerance(target.borrow, p.loanDecimals)) {
    plan.repayAll = target.borrow === 0n;
    plan.borrow = target.borrow - p.keeper.borrow;
    borrow += plan.borrow;
  } else if (p.keeper.borrow + tolerance(target.borrow, p.loanDecimals) < target.borrow) {
    const liquidity = supply > borrow ? supply - borrow : 0n;
    const want = target.borrow - p.keeper.borrow;
    const amount = want < liquidity ? want : liquidity;
    if (amount > 0n) {
      const after = p.keeper.borrow + amount;
      // Borrowing `after` stays under KEEPER_MAX_LTV_SHARE of the way to liquidation, or the collateral comes first.
      const capacity = (p.collateralValue * p.lltv * KEEPER_MAX_LTV_SHARE) / (10n ** 18n * 10_000n);
      if (after > capacity) {
        const needed = (after * 10n ** 18n * 10_000n) / (p.lltv * KEEPER_TOPUP_LTV_SHARE);
        plan.collateralValue = needed > p.collateralValue ? needed - p.collateralValue : 0n;
      }
      plan.borrow = amount;
      borrow += amount;
    }
  }
  if (p.keeper.supply > target.supply + tolerance(target.supply, p.loanDecimals)) {
    const liquidity = supply > borrow ? supply - borrow : 0n;
    const want = p.keeper.supply - target.supply;
    const amount = want < liquidity ? want : liquidity;
    if (amount > 0n) plan.supply = -amount;
  }
  return plan;
}
