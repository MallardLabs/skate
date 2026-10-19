import { maxUint256 } from "viem";
import type { DeleverageArgs, OpenArgs, RepayArgs } from "./bundles";
import { BPS, collateralValue, leverageToBps, mulDivDown, mulDivUp, ORACLE_PRICE_SCALE, toSharesDown } from "./math";
import { positionMetrics, type PositionMetrics } from "./position";
import { FEED_STALE_AFTER_S, type MarketSnapshot, type UserPosition } from "./reads";
import {
  assertWithinOracle,
  DEFAULT_DEADLINE_SECONDS,
  DEFAULT_MAX_ORACLE_DEVIATION_BPS,
  DEFAULT_SLIPPAGE_BPS,
  oracleAmountOut,
  oracleFloorX36,
  oracleMinOut,
  PriceDeviationError,
  shortfallBps,
  StalePriceError,
  type Quoter,
} from "./swap";

export interface Preview {
  collateral: bigint;
  debt: bigint;
  metrics: PositionMetrics;
  /** USDG lost to swap fees, price impact and slippage buffer in this action (approximate, at oracle price). */
  swapCost: bigint;
  /**
   * The most this action's swap can cost, in USDG at the oracle price, if the fill lands exactly on its minimum
   * (e.g. when sandwiched). The bundle reverts rather than fill any worse.
   */
  worstCaseSwapCost: bigint;
  /** How far the quote is below the oracle value, in bps (fee + price impact + any pool dislocation). */
  oracleDeviationBps: number;
  /**
   * The swap's on-chain loss limit: the most it can fill below the oracle value before the bundle reverts, in bps of
   * the swap's oracle value. `worstCaseSwapCost` is this plan's actual limit in USDG and never exceeds it.
   */
  maxLossBps: number;
  /** skate9's fee this action pays from proceeds (closes of account-held positions), in USDG. */
  skateFee?: bigint;
}

/** Swap protection settings shared by every planner. */
export interface ProtectionOptions {
  /** Slippage limit against the quote, in bps (default 30). */
  slippageBps?: number;
  /**
   * Refuse when the quote is this far below the oracle value, in bps (default 150). With slippage on top it is also
   * the on-chain limit vs the oracle, so it caps what a pool pushed before quoting can cost.
   */
  maxOracleDeviationBps?: number;
  /**
   * Cap the worst case at this share of the position's equity, in bps (200 = 2%). Leverage multiplies the swap, so
   * the swap's on-chain limit is tightened to fit, and planning refuses if the current quote can't. Default: no cap.
   * Positions near liquidation have little equity, so a cap on exits can block them.
   */
  maxEquityLossBps?: number;
  /** Seconds from the snapshot's block time until the swap expires (default 600). */
  deadlineSeconds?: number;
  /**
   * Price age in seconds past which the price counts as stale. Default: the account factory's price guard (the
   * snapshot's `openCheck`, the same check the account runs on-chain), or the 30-minute `priceStale` without one.
   */
  maxStalenessSeconds?: number;
  /**
   * Refuse to plan on a stale or paused price (StalePriceError). Default: increases refuse (the account would revert
   * anyway); decreases and closes don't, since they cut risk and keep the oracle limits. false allows increases;
   * true also refuses decreases and closes.
   */
  refuseWhenStale?: boolean;
}

const bump = (x: bigint, bps: bigint) => (x * (BPS + bps) + BPS - 1n) / BPS;
const trim = (x: bigint, bps: bigint) => (x * (BPS - bps)) / BPS;
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** Extra interest buffer applied to debt when repaying in full, so accrual between quote and inclusion is covered. */
const ACCRUAL_BUFFER_BPS = 5n;

function bpsOption(name: string, v: number, below = 10_000): number {
  if (!Number.isInteger(v) || v < 0 || v >= below) throw new Error(`Invalid ${name}: ${v}`);
  return v;
}

/** The on-chain limit vs the oracle, in bps of the swap, before any equity cap: max deviation + slippage. */
export const maxSwapLossBps = (o: ProtectionOptions = {}): number =>
  (o.maxOracleDeviationBps ?? DEFAULT_MAX_ORACLE_DEVIATION_BPS) + (o.slippageBps ?? DEFAULT_SLIPPAGE_BPS);

/**
 * The most a sandwich or a pushed pool can cost, in bps of equity, for a swap `swapToEquity` times the equity: L − 1
 * to open from the collateral or close to it, L to open from USDG or close to USDG, the change in L to adjust.
 * Pool fees and price impact count toward it.
 */
export function worstCaseEquityLossBps(swapToEquity: number, o: ProtectionOptions = {}): number {
  const loss = maxSwapLossBps(o) * Math.max(swapToEquity, 0);
  return o.maxEquityLossBps === undefined ? loss : Math.min(loss, o.maxEquityLossBps);
}

/**
 * Throws StalePriceError (or, on a delisted market, a plain error) when the price can't be used: the account factory's
 * price guard says so (`openCheck`), or, without one, the 30-minute `priceStale`, or past `maxStalenessSeconds`.
 */
export function assertFreshPrice(
  snap: MarketSnapshot,
  o: Pick<ProtectionOptions, "maxStalenessSeconds"> = {},
  action: "increase" | "reduce" = "increase",
): void {
  const age = Math.max(0, Number(snap.timestamp) - snap.priceUpdatedAt);
  const check = snap.openCheck ?? null;
  const blocked =
    o.maxStalenessSeconds !== undefined ? age > o.maxStalenessSeconds : check !== null ? check !== "ok" : snap.priceStale;
  if (!blocked) return;
  if (check === "unlisted") throw new Error(`${snap.market.symbol} isn't open for new positions.`);
  const maxAge = o.maxStalenessSeconds ?? (snap.guard?.maxAge[0] || FEED_STALE_AFTER_S);
  throw new StalePriceError(snap.market.symbol, age, maxAge, action, check === "paused" ? "paused" : "stale");
}

function protection(snap: MarketSnapshot, o: ProtectionOptions, action: "increase" | "reduce") {
  const slippageBps = bpsOption("slippageBps", o.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  const maxDeviationBps = bpsOption("maxOracleDeviationBps", o.maxOracleDeviationBps ?? DEFAULT_MAX_ORACLE_DEVIATION_BPS);
  const equityCap = o.maxEquityLossBps === undefined ? undefined : bpsOption("maxEquityLossBps", o.maxEquityLossBps, 2 ** 31);
  const deadlineSeconds = o.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS;
  if (!Number.isInteger(deadlineSeconds) || deadlineSeconds <= 0) throw new Error(`Invalid deadlineSeconds: ${deadlineSeconds}`);
  if (snap.oraclePrice <= 0n) throw new Error("No oracle price");

  if (o.refuseWhenStale ?? action === "increase") assertFreshPrice(snap, o, action);

  const swapLossBps = maxDeviationBps + slippageBps;
  return {
    slip: BigInt(slippageBps),
    maxDeviationBps,
    deadline: snap.timestamp + BigInt(deadlineSeconds),
    /** On-chain limit vs the oracle for a swap worth `swapValue` USDG on `equity`, in bps of the swap. */
    lossLimitBps(swapValue: bigint, equity: bigint): number {
      if (equityCap === undefined || swapValue <= 0n) return swapLossBps;
      const cap = equity > 0n ? (BigInt(equityCap) * equity) / swapValue : 0n;
      return cap < BigInt(swapLossBps) ? Number(cap) : swapLossBps;
    },
  };
}

type Direction = "sellCollateral" | "buyCollateral";

/**
 * The swap's on-chain bounds: `planned` (the quote less slippage, or the oracle-sized target) raised to the oracle
 * limit on the amount sold, plus the matching per-unit floor. A pool pushed before quoting can lower the quote but
 * not this limit. Refuses when even the expected fill misses the limit (only possible under an equity cap).
 */
function swapBounds(snap: MarketSnapshot, direction: Direction, amountIn: bigint, planned: bigint, expectedOut: bigint, limitBps: number) {
  const oracleMin = oracleMinOut(amountIn, snap.oraclePrice, direction, limitBps);
  if (expectedOut < oracleMin) {
    const fair = oracleAmountOut(amountIn, snap.oraclePrice, direction);
    throw new PriceDeviationError(shortfallBps(fair, expectedOut, "received"), limitBps);
  }
  return { minOut: max(planned, oracleMin), minPriceX36: oracleFloorX36(snap.oraclePrice, direction, limitBps) };
}

/**
 * The value, in loan token, an increase must buy so the whole position lands on `leverageBps` after pool fees:
 * X·P = (L·eq − V0)(1−f) / (1 − f + L·f), all in bps, where V0 is the collateral's value before the swap. Zero when
 * the position is already there. contracts/test/vectors pins it for the contract tests' planner mirror.
 */
export function increaseSwapValue(leverageBps: bigint, equity: bigint, collateralValue: bigint, feeBps: bigint): bigint {
  const num = (leverageBps * equity) / BPS - collateralValue;
  return num > 0n ? (num * (BPS - feeBps) * BPS) / ((BPS - feeBps) * BPS + leverageBps * feeBps) : 0n;
}

/** Pool LP fee in bps, used to size swaps so the position lands on the target leverage. */
const poolFeeBps = (snap: MarketSnapshot) => BigInt(snap.swapFeeBps);

/** Max leverage Morpho allows, and the cap Skate's slider uses (5 LTV points of headroom). */
export function leverageLimits(lltv: bigint) {
  const l = Number(lltv) / 1e18;
  return { max: 1 / (1 - l), recommendedMax: 1 / (1 - (l - 0.05)) };
}

export function currentLeverage(snap: MarketSnapshot, pos: UserPosition): number {
  return positionMetrics(snap.market, pos, snap.oraclePrice).leverage;
}

export interface IncreasePlan {
  args: OpenArgs;
  preview: Preview;
}

/**
 * Plan an open / increase to `targetLeverage` on the whole position, optionally adding new equity.
 * Exactly one of `addCollateral` / `addLoan` is normally non-zero for a fresh position.
 * @throws PriceDeviationError when buying the collateral would cost more than `maxOracleDeviationBps` over the oracle.
 * @throws StalePriceError on a stale price, unless `refuseWhenStale` is false.
 */
export async function planIncrease(
  p: {
    snap: MarketSnapshot;
    position: UserPosition;
    addCollateral?: bigint;
    addLoan?: bigint;
    targetLeverage: number;
    quoter: Quoter;
  } & ProtectionOptions,
): Promise<IncreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const addC = p.addCollateral ?? 0n;
  const addU = p.addLoan ?? 0n;
  const guard = protection(snap, p, "increase");
  const fee = poolFeeBps(snap);
  const L = leverageToBps(p.targetLeverage);
  if (L < BPS) throw new Error("Leverage must be at least 1x");

  // Value terms in USDG raw units. eq is the equity the position will have before this action's swap fees.
  const baseCollateral = position.collateral + addC;
  const V0 = collateralValue(baseCollateral, snap.oraclePrice);
  const eq = V0 - position.debt + addU;
  if (eq <= 0n) throw new Error("Position has no equity");

  if ((L * eq) / BPS <= V0 && addU === 0n) throw new Error("Target leverage is not above the current leverage");
  const extraValue = increaseSwapValue(L, eq, V0, fee);
  // The collateral the swap must deliver, sized at the oracle price.
  const target = mulDivDown(extraValue, ORACLE_PRICE_SCALE, snap.oraclePrice);

  // USDG the pool wants for exactly the target. Refuse if that's too far above the oracle value: the pool is thin,
  // off-market, or being manipulated.
  const needed = await quoter.quoteIn(m.pool, m.loan.address, target);
  const oracleDeviationBps = assertWithinOracle(
    mulDivUp(target, snap.oraclePrice, ORACLE_PRICE_SCALE),
    needed,
    "paid",
    guard.maxDeviationBps,
  );
  // Slippage buffer on top. USDG equity covers part of it; if it over-covers, the swap simply returns more.
  const withBuffer = bump(needed, guard.slip);
  const borrowAssets = withBuffer > addU ? withBuffer - addU : 0n;
  const amountIn = borrowAssets + addU;

  const out = await quoter.quote(m.pool, m.loan.address, amountIn);
  // Minimum output: the target (or, when USDG equity over-covers it, the quote less slippage), raised to the oracle
  // limit on all the USDG sold. Also what's supplied up front.
  const maxLossBps = guard.lossLimitBps(amountIn, eq);
  const planned = max(target, trim(out, guard.slip));
  const { minOut: minCollateralOut, minPriceX36 } = swapBounds(snap, "buyCollateral", amountIn, planned, out, maxLossBps);
  const collateral = baseCollateral + out;
  const debt = position.debt + borrowAssets;

  return {
    args: {
      equityCollateral: addC,
      equityLoan: addU,
      borrowAssets,
      minCollateralOut,
      minPriceX36,
      deadline: guard.deadline,
    },
    preview: {
      collateral,
      debt,
      swapCost: amountIn - collateralValue(out, snap.oraclePrice),
      worstCaseSwapCost: amountIn - collateralValue(minCollateralOut, snap.oraclePrice),
      oracleDeviationBps,
      maxLossBps,
      metrics: positionMetrics(m, { collateral, debt }, snap.oraclePrice),
    },
  };
}

export interface DecreasePlan {
  args: DeleverageArgs;
  preview: Preview;
  /** True when this plan clears all debt. */
  closes: boolean;
}

/**
 * Plan a partial deleverage down to `targetLeverage` (> 1) by selling collateral to repay debt.
 * @throws PriceDeviationError when the sale would fetch more than `maxOracleDeviationBps` below the oracle value.
 * @throws StalePriceError on a stale price, only if `refuseWhenStale` is true.
 */
export async function planDecrease(
  p: {
    snap: MarketSnapshot;
    position: UserPosition;
    targetLeverage: number;
    quoter: Quoter;
    /** skate9's fee owed by an account-held position; only used when the decrease turns into a full close. */
    feeOwed?: bigint;
  } & ProtectionOptions,
): Promise<DecreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const guard = protection(snap, p, "reduce");
  const fee = poolFeeBps(snap);
  const L = leverageToBps(p.targetLeverage);

  const V = collateralValue(position.collateral, snap.oraclePrice);
  const eq = V - position.debt;
  if (eq <= 0n) throw new Error("Position has no equity");
  // S·P = (V − L·eq) / (1 − L·f)
  const num = V - (L * eq) / BPS;
  if (num <= 0n) throw new Error("Target leverage is not below the current leverage");
  const sellValue = (num * BPS * BPS) / (BPS * BPS - L * fee);
  const collateralToSell = mulDivDown(sellValue, ORACLE_PRICE_SCALE, snap.oraclePrice);

  const expectedOut = await quoter.quote(m.pool, m.collateral.address, collateralToSell);
  const fair = collateralValue(collateralToSell, snap.oraclePrice);
  const oracleDeviationBps = assertWithinOracle(fair, expectedOut, "received", guard.maxDeviationBps);
  const maxLossBps = guard.lossLimitBps(fair, eq);
  const { minOut: minLoanOut, minPriceX36 } = swapBounds(
    snap,
    "sellCollateral",
    collateralToSell,
    trim(expectedOut, guard.slip),
    expectedOut,
    maxLossBps,
  );
  // Burn shares worth a little less than the guaranteed USDG so interest accrued before inclusion is covered.
  const repayShares = toSharesDown(
    trim(minLoanOut, ACCRUAL_BUFFER_BPS),
    snap.state.totalBorrowAssets,
    snap.state.totalBorrowShares,
  );
  if (repayShares >= position.borrowShares) {
    return planClose({ ...p, receive: "collateral" });
  }

  const collateral = position.collateral - collateralToSell;
  const debt = position.debt - trim(minLoanOut, ACCRUAL_BUFFER_BPS);
  return {
    args: {
      repayShares,
      collateralToSell,
      minLoanOut,
      minPriceX36,
      deadline: guard.deadline,
      withdrawRest: false,
    },
    preview: {
      collateral,
      debt,
      swapCost: fair - expectedOut,
      worstCaseSwapCost: fair - minLoanOut,
      oracleDeviationBps,
      maxLossBps,
      metrics: positionMetrics(m, { collateral, debt }, snap.oraclePrice),
    },
    closes: false,
  };
}

/**
 * Plan a full close. `receive: "collateral"` sells just enough to repay and returns the rest as the asset;
 * `receive: "loan"` sells everything and returns USDG.
 * @throws PriceDeviationError when the sale would fetch more than `maxOracleDeviationBps` below the oracle value.
 * @throws StalePriceError on a stale price, only if `refuseWhenStale` is true.
 */
export async function planClose(
  p: {
    snap: MarketSnapshot;
    position: UserPosition;
    receive: "collateral" | "loan";
    quoter: Quoter;
    /** skate9's fee owed by an account-held position (account.ts feeOwed). The sale covers it too. */
    feeOwed?: bigint;
  } & ProtectionOptions,
): Promise<DecreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const guard = protection(snap, p, "reduce");
  const skateFee = p.feeOwed ?? 0n;
  // What the sale must return: the debt with an accrual buffer, plus skate9's fee, which the account pays from it.
  const debtAtInclusion = bump(position.debt + skateFee, ACCRUAL_BUFFER_BPS);
  const eq = collateralValue(position.collateral, snap.oraclePrice) - position.debt;
  const zero = positionMetrics(m, { collateral: 0n, debt: 0n }, snap.oraclePrice);

  if (p.receive === "loan") {
    const expectedOut = await quoter.quote(m.pool, m.collateral.address, position.collateral);
    const fair = collateralValue(position.collateral, snap.oraclePrice);
    const oracleDeviationBps = assertWithinOracle(fair, expectedOut, "received", guard.maxDeviationBps);
    const maxLossBps = guard.lossLimitBps(fair, eq);
    // Sized on today's collateral; the per-unit floor also covers whatever balance the max withdrawal finds.
    const { minOut: minLoanOut, minPriceX36 } = swapBounds(
      snap,
      "sellCollateral",
      position.collateral,
      trim(expectedOut, guard.slip),
      expectedOut,
      maxLossBps,
    );
    if (minLoanOut < debtAtInclusion) throw new Error("Collateral no longer covers the debt");
    return {
      args: {
        repayShares: position.borrowShares,
        collateralToSell: maxUint256,
        minLoanOut,
        minPriceX36,
        deadline: guard.deadline,
        withdrawRest: false,
      },
      preview: {
        collateral: 0n,
        debt: 0n,
        swapCost: fair - expectedOut,
        worstCaseSwapCost: fair - minLoanOut,
        oracleDeviationBps,
        maxLossBps,
        metrics: zero,
        skateFee,
      },
      closes: true,
    };
  }

  // Collateral the pool wants for exactly the debt; refuse if that's too far above its oracle value.
  const sellExact = await quoter.quoteIn(m.pool, m.collateral.address, debtAtInclusion);
  const oracleDeviationBps = assertWithinOracle(
    mulDivUp(debtAtInclusion, ORACLE_PRICE_SCALE, snap.oraclePrice),
    sellExact,
    "paid",
    guard.maxDeviationBps,
  );
  let collateralToSell = bump(sellExact, guard.slip);
  if (collateralToSell > position.collateral) collateralToSell = position.collateral;
  const sold = collateralValue(collateralToSell, snap.oraclePrice);
  const maxLossBps = guard.lossLimitBps(sold, eq);
  // The swap must cover the debt and clear the oracle limit on what it sells. Only an equity cap can make the
  // oracle limit the higher one, so only then is the expected fill worth quoting.
  const oracleMin = oracleMinOut(collateralToSell, snap.oraclePrice, "sellCollateral", maxLossBps);
  const expectedOut = oracleMin > debtAtInclusion ? await quoter.quote(m.pool, m.collateral.address, collateralToSell) : oracleMin;
  const { minOut: minLoanOut, minPriceX36 } = swapBounds(
    snap,
    "sellCollateral",
    collateralToSell,
    debtAtInclusion,
    expectedOut,
    maxLossBps,
  );
  return {
    args: {
      repayShares: position.borrowShares,
      collateralToSell,
      minLoanOut,
      minPriceX36,
      deadline: guard.deadline,
      withdrawRest: true,
    },
    preview: {
      collateral: 0n,
      debt: 0n,
      // The swap's USDG beyond the debt comes back to the wallet, so only the fill below oracle value is a cost.
      swapCost: collateralValue(sellExact, snap.oraclePrice) - debtAtInclusion,
      worstCaseSwapCost: sold - minLoanOut,
      oracleDeviationBps,
      maxLossBps,
      metrics: zero,
      skateFee,
    },
    closes: true,
  };
}

export interface RepayPlan {
  args: RepayArgs;
  preview: Preview;
  /** Collateral that comes back to the wallet. */
  returned: bigint;
  /** True when this plan clears the debt and returns all the collateral. */
  closes: boolean;
}

/** A repay moves no tokens through the pool: nothing to lose to a swap. */
const noSwap = { swapCost: 0n, worstCaseSwapCost: 0n, oracleDeviationBps: 0, maxLossBps: 0 } as const;

/**
 * Plan a close that never touches the pool: repay the whole debt with USDG from the wallet and take every unit of
 * collateral back. It pulls the debt plus ACCRUAL_BUFFER_BPS, for interest accrued before inclusion, and the bundle
 * returns what's left. With no swap there's no slippage, no MEV and no oracle limit, so it works however far the pool
 * trades from the oracle, and on a stale price.
 */
export function planRepayClose(p: { snap: MarketSnapshot; position: UserPosition; feeOwed?: bigint }): RepayPlan {
  const { snap, position } = p;
  if (position.collateral === 0n && position.borrowShares === 0n) throw new Error("No position to close");
  const owes = position.borrowShares > 0n;
  const fee = p.feeOwed ?? 0n;
  const skateFee = owes || position.collateral > 0n ? fee : 0n;
  // With no debt left, the account takes the fee in collateral at the oracle price (SkateAccount._settleFee).
  const value = collateralValue(position.collateral, snap.oraclePrice);
  const taken = !owes && fee > 0n ? (fee >= value ? position.collateral : (position.collateral * fee + value - 1n) / value) : 0n;
  return {
    args: {
      // The debt with an accrual buffer, plus skate9's fee for an account-held position (paid from what's pulled).
      pull: owes ? bump(position.debt + skateFee, ACCRUAL_BUFFER_BPS) : 0n,
      // The adapter reads the position's share balance when the bundle runs, so no dust is left behind.
      repayShares: owes ? maxUint256 : 0n,
      withdrawCollateral: position.collateral > 0n ? maxUint256 : 0n,
    },
    preview: {
      collateral: 0n,
      debt: 0n,
      ...noSwap,
      metrics: positionMetrics(snap.market, { collateral: 0n, debt: 0n }, snap.oraclePrice),
      skateFee,
    },
    returned: position.collateral - taken,
    closes: true,
  };
}

/**
 * Plan a partial repay from the wallet, no swap: burn the borrow shares `repayAssets` USDG covers and keep all the
 * collateral, so leverage drops. Shares are sized a little under the USDG pulled, so interest accrued before inclusion
 * is covered; the rest comes back. `repayAssets` at or above the debt clears it all (the collateral still stays).
 */
export function planRepay(p: {
  snap: MarketSnapshot;
  position: UserPosition;
  repayAssets: bigint;
  /** skate9's fee owed by an account-held position: the account adds it to the debt first, so "all" covers it. */
  feeOwed?: bigint;
}): RepayPlan {
  const { snap, position, repayAssets } = p;
  if (repayAssets <= 0n) throw new Error("Nothing to repay");
  if (position.borrowShares === 0n) throw new Error("No debt to repay");
  const all = repayAssets >= position.debt;
  const pull = all ? bump(position.debt + (p.feeOwed ?? 0n), ACCRUAL_BUFFER_BPS) : repayAssets;
  const repayShares = all
    ? maxUint256
    : toSharesDown(trim(repayAssets, ACCRUAL_BUFFER_BPS), snap.state.totalBorrowAssets, snap.state.totalBorrowShares);
  if (repayShares === 0n) throw new Error("Amount too small to repay");
  const debt = all ? 0n : position.debt - trim(repayAssets, ACCRUAL_BUFFER_BPS);
  const collateral = position.collateral;
  return {
    args: { pull, repayShares, withdrawCollateral: 0n },
    preview: { collateral, debt, ...noSwap, metrics: positionMetrics(snap.market, { collateral, debt }, snap.oraclePrice) },
    returned: 0n,
    closes: false,
  };
}
