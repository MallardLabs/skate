import { maxUint256 } from "viem";
import type { AccountVersion } from "./abis";
import type { AccountOpenArgs } from "./account";
import type { DeleverageArgs, RepayArgs } from "./bundles";
import { BPS, collateralValue, leverageToBps, mulDivDown, mulDivUp, ORACLE_PRICE_SCALE, toSharesDown, WAD } from "./math";
import { positionMetrics, type PositionMetrics } from "./position";
import {
  FEED_STALE_AFTER_S,
  isPriced,
  poolFeePipsToBps,
  PriceUnavailableError,
  requirePrice,
  type AnyMarketSnapshot,
  type MarketSnapshot,
  type UnpricedMarketSnapshot,
  type UserPosition,
} from "./reads";
import {
  assertWithinOracle,
  DEFAULT_DEADLINE_SECONDS,
  DEFAULT_MAX_ORACLE_DEVIATION_BPS,
  DEFAULT_SLIPPAGE_BPS,
  MAX_SELL_TOLERANCE_BPS,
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
  /**
   * skate9's fee on this action (positions held in a skate9 account), in USDG: on what a buy puts in, on what a sale
   * brings back, and on collateral withdrawn (paid in the asset, valued here at the oracle price).
   */
  skateFee?: bigint;
}

/** Whether a version's accounts round skate9's fee up (v9 on) or down (v8 and older). */
export const feeRoundsUp = (version: AccountVersion | null | undefined): boolean => (version ?? 0) >= 9;

/** skate9's fee on `amount` at `feeBps`, rounded as the account rounds it: up from v9 (`roundUp`), down before. */
export const tradeFee = (amount: bigint, feeBps: number | bigint, roundUp = false): bigint =>
  roundUp ? (amount * BigInt(feeBps) + BPS - 1n) / BPS : (amount * BigInt(feeBps)) / BPS;

/**
 * skate9's fee on a sale, as SkateAccount.reduce charges it: on what the sale brings back or the oracle value of the
 * collateral sold, whichever is more. The sale's proceeds must cover the repayment and this fee.
 */
export const saleFee = (received: bigint, fairValue: bigint, feeBps: number | bigint, roundUp = false): bigint =>
  tradeFee(received > fairValue ? received : fairValue, feeBps, roundUp);

/**
 * The loan token to put into a buy so that, after skate9's fee comes out of it, at least `net` is swapped: the
 * account takes `tradeFee(gross)` and swaps the rest.
 */
export function grossOfTradeFee(net: bigint, feeBps: number | bigint, roundUp = false): bigint {
  const f = BigInt(feeBps);
  if (f === 0n || net === 0n) return net;
  let gross = (net * BPS + BPS - f - 1n) / (BPS - f);
  while (gross - tradeFee(gross, f, roundUp) < net) gross += 1n;
  while (gross > net && gross - 1n - tradeFee(gross - 1n, f, roundUp) >= net) gross -= 1n;
  return gross;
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
   * skate9's fee on each trade, in bps: the holder's own factory's fee (readHoldings' `tradeFeeBps`; the snapshot's
   * for the current account). 0, the default, for a position on the wallet, whose bundles charge none. An older
   * account version charges its own factory's fee, not 0.
   */
  tradeFeeBps?: number;
  /**
   * The account version the plan is for, which rounds skate9's fee: up from v9, down before. Default: the
   * snapshot's (the deployment's current version). Pass the holder's for a position on an older account.
   */
  accountVersion?: AccountVersion;
  /**
   * Price age in seconds past which the price counts as stale. Default: the account factory's price guard (the
   * snapshot's `openCheck`, the same check the account runs on-chain), or `priceStale` (the chain's feed heartbeat
   * plus grace) without one.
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
 * price guard says so (`openCheck`), or, without one, `priceStale`, or past `maxStalenessSeconds`. Any answer of the
 * open check but "ok" or "stale" (paused, a pool far under the oracle, another refusal, or a check that couldn't be
 * read) shuts increases whatever age is allowed, each with its own reason. PriceUnavailableError on a market with no
 * price at all.
 */
export function assertFreshPrice(
  snap: MarketSnapshot,
  o: Pick<ProtectionOptions, "maxStalenessSeconds"> = {},
  action: "increase" | "reduce" = "increase",
): void {
  requirePrice(snap);
  const age = Math.max(0, Number(snap.timestamp) - snap.priceUpdatedAt);
  const check = snap.openCheck ?? null;
  // A custom window only changes how old a price may be: a paused, unlisted, refused or unread market stays shut to new
  // money (A:H655, 2026-10-29 final F-10, N-4).
  const shut = action === "increase" && check !== null && check !== "ok" && check !== "stale";
  const blocked =
    shut ||
    (o.maxStalenessSeconds !== undefined ? age > o.maxStalenessSeconds : check !== null ? check !== "ok" : snap.priceStale);
  if (!blocked) return;
  if (check === "unlisted") throw new Error(`${snap.market.symbol} isn't open for new positions.`);
  // The chain's own age past which a price looks frozen, not Robinhood Chain's on every chain (2026-10-29 final D-06).
  const maxAge = o.maxStalenessSeconds ?? (snap.guard?.maxAge[0] || (snap.feedStaleAfterS ?? FEED_STALE_AFTER_S));
  const reason = check === null || check === "ok" ? "stale" : check;
  throw new StalePriceError(snap.market.symbol, age, maxAge, action, reason);
}

/**
 * The protection settings, defaulted and checked (whole bps in range, a whole positive deadline, skate9's fee at most
 * 1%): throws "Invalid <name>: <value>" otherwise. Every planner runs it before planning.
 */
export function protectionInputs(o: ProtectionOptions) {
  const slippageBps = bpsOption("slippageBps", o.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  const maxDeviationBps = bpsOption("maxOracleDeviationBps", o.maxOracleDeviationBps ?? DEFAULT_MAX_ORACLE_DEVIATION_BPS);
  const equityCap = o.maxEquityLossBps === undefined ? undefined : bpsOption("maxEquityLossBps", o.maxEquityLossBps, 2 ** 31);
  const deadlineSeconds = o.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS;
  if (!Number.isInteger(deadlineSeconds) || deadlineSeconds <= 0) throw new Error(`Invalid deadlineSeconds: ${deadlineSeconds}`);
  const tradeFeeBps = bpsOption("tradeFeeBps", o.tradeFeeBps ?? 0, 101);
  return { slippageBps, maxDeviationBps, equityCap, deadlineSeconds, tradeFeeBps };
}

/**
 * The widest oracle limit an exit may opt into: the most a skate9 account lets a sale fill under the oracle
 * (MAX_SELL_TOLERANCE_BPS), less the slippage on top. Pass it as `maxOracleDeviationBps` when a sale is refused
 * because the oracle sits above the market (a frozen price); the default stays DEFAULT_MAX_ORACLE_DEVIATION_BPS.
 */
export const widestExitDeviationBps = (slippageBps = DEFAULT_SLIPPAGE_BPS): number => MAX_SELL_TOLERANCE_BPS - slippageBps;

function protection(snap: MarketSnapshot, o: ProtectionOptions, action: "increase" | "reduce") {
  const { slippageBps, maxDeviationBps, equityCap, deadlineSeconds, tradeFeeBps } = protectionInputs(o);
  if (action === "reduce" && maxDeviationBps + slippageBps > MAX_SELL_TOLERANCE_BPS) {
    throw new Error(`Invalid maxOracleDeviationBps: ${maxDeviationBps} plus ${slippageBps} slippage is past ${MAX_SELL_TOLERANCE_BPS} bps`);
  }
  if (!isPriced(snap as AnyMarketSnapshot)) throw new PriceUnavailableError(snap.market.symbol);

  if (o.refuseWhenStale ?? action === "increase") assertFreshPrice(snap, o, action);

  const swapLossBps = maxDeviationBps + slippageBps;
  return {
    slip: BigInt(slippageBps),
    tradeFee: BigInt(tradeFeeBps),
    /** The account rounds the fee up (v9 on). */
    up: feeRoundsUp(o.accountVersion ?? snap.accountVersion),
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

/**
 * The pool's LP fee in whole bps, rounded up, to size swaps so the position lands on the target leverage: from the
 * key's pips when the snapshot has them (refusing a dynamic-fee pool), else the snapshot's bps.
 */
export function poolFeeBps(snap: Pick<MarketSnapshot, "swapFeeBps" | "swapFeePips">): bigint {
  if (snap.swapFeePips !== undefined) return poolFeePipsToBps(snap.swapFeePips);
  if (!Number.isFinite(snap.swapFeeBps) || snap.swapFeeBps < 0) throw new Error(`Invalid pool fee: ${snap.swapFeeBps}`);
  return BigInt(Math.ceil(snap.swapFeeBps));
}

/** Max leverage Morpho allows, and the cap Skate's slider uses (5 LTV points of headroom). */
export function leverageLimits(lltv: bigint) {
  const l = Number(lltv) / 1e18;
  return { max: 1 / (1 - l), recommendedMax: 1 / (1 - (l - 0.05)) };
}

export function currentLeverage(snap: MarketSnapshot, pos: UserPosition): number {
  return positionMetrics(snap.market, pos, requirePrice(snap).oraclePrice).leverage;
}

export interface IncreasePlan {
  /** The open. The planners set `maxLtv`, the LTV ceiling a v9 account holds it to (openLtvCeiling). */
  args: AccountOpenArgs;
  preview: Preview;
}

/** How far above the worst fill a plan accepts its LTV ceiling sits: interest and a small price move in between. */
export const OPEN_LTV_MARGIN = 10n ** 16n; // 1 LTV point

/**
 * The highest LTV (WAD) a buy may leave the position at: where the plan lands if its swap fills on its minimum, plus
 * OPEN_LTV_MARGIN, never past the LLTV. It follows the leverage the owner chose, whatever position the plan was told
 * about: an open sized on a wrong read (a lying RPC reporting collateral that isn't there) lands far above it, and a
 * v9 account reverts it.
 */
export function openLtvCeiling(lltv: bigint, debt: bigint, worstValue: bigint): bigint {
  const worst = worstValue > 0n ? (debt * WAD + worstValue - 1n) / worstValue : lltv;
  const ceiling = worst + OPEN_LTV_MARGIN;
  return ceiling < lltv ? ceiling : lltv;
}

/**
 * Plan an open / increase to `targetLeverage` on the whole position, optionally adding new equity.
 * Exactly one of `addCollateral` / `addLoan` is normally non-zero for a fresh position. With a `tradeFeeBps`, skate9's
 * fee is borrowed on top (the last loop): the swap still buys the whole target, and the fee joins the debt, so the
 * position lands a touch above `targetLeverage`.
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
  // Slippage buffer on top. USDG equity covers part of it; if it over-covers, the swap simply returns more. skate9's
  // fee comes out of what goes in before the swap, so it's borrowed on top.
  const withBuffer = bump(needed, guard.slip);
  const gross = grossOfTradeFee(withBuffer, guard.tradeFee, guard.up);
  const borrowAssets = gross > addU ? gross - addU : 0n;
  const amountIn = borrowAssets + addU;
  const skateFee = tradeFee(amountIn, guard.tradeFee, guard.up);
  const swapIn = amountIn - skateFee;

  const out = await quoter.quote(m.pool, m.loan.address, swapIn);
  // Minimum output: the target (or, when USDG equity over-covers it, the quote less slippage), raised to the oracle
  // limit on all the USDG swapped. Also what's supplied up front.
  const maxLossBps = guard.lossLimitBps(swapIn, eq);
  const planned = max(target, trim(out, guard.slip));
  const { minOut: minCollateralOut, minPriceX36 } = swapBounds(snap, "buyCollateral", swapIn, planned, out, maxLossBps);
  const collateral = baseCollateral + out;
  const debt = position.debt + borrowAssets;
  const maxLtv = openLtvCeiling(m.params.lltv, debt, collateralValue(baseCollateral + minCollateralOut, snap.oraclePrice));

  return {
    args: {
      equityCollateral: addC,
      equityLoan: addU,
      borrowAssets,
      minCollateralOut,
      minPriceX36,
      deadline: guard.deadline,
      routeIn: swapIn,
      maxFeeBps: Number(guard.tradeFee),
      maxLtv,
    },
    preview: {
      collateral,
      debt,
      swapCost: swapIn - collateralValue(out, snap.oraclePrice),

      worstCaseSwapCost: swapIn - collateralValue(minCollateralOut, snap.oraclePrice),
      oracleDeviationBps,
      maxLossBps,
      metrics: positionMetrics(m, { collateral, debt }, snap.oraclePrice),
      ...(skateFee > 0n && { skateFee }),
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
  } & ProtectionOptions,
): Promise<DecreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const guard = protection(snap, p, "reduce");
  // The sale pays the pool's fee on what it sells and skate9's on the more of what it brings back and its oracle
  // value: the oracle value while the pool's fee keeps the proceeds under it, so both come off that value
  // (2026-10-29 final D-25).
  const fee = poolFeeBps(snap) + guard.tradeFee;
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
  // Burn shares worth a little less than the guaranteed USDG less skate9's fee, so interest accrued before inclusion
  // is covered and the proceeds left over pay the fee.
  const repayAssets = trim(minLoanOut - saleFee(minLoanOut, fair, guard.tradeFee, guard.up), ACCRUAL_BUFFER_BPS);
  const repayShares = toSharesDown(repayAssets, snap.state.totalBorrowAssets, snap.state.totalBorrowShares);
  if (repayShares >= position.borrowShares) {
    return planClose({ ...p, receive: "collateral" });
  }

  const collateral = position.collateral - collateralToSell;
  const debt = position.debt - repayAssets;
  const skateFee = saleFee(expectedOut, fair, guard.tradeFee, guard.up);
  return {
    args: {
      repayShares,
      collateralToSell,
      minLoanOut,
      minPriceX36,
      deadline: guard.deadline,
      withdrawRest: false,
      routeIn: collateralToSell,
    },
    preview: {
      collateral,
      debt,
      swapCost: fair - expectedOut,
      worstCaseSwapCost: fair - minLoanOut,
      oracleDeviationBps,
      maxLossBps,
      metrics: positionMetrics(m, { collateral, debt }, snap.oraclePrice),
      ...(skateFee > 0n && { skateFee }),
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
  } & ProtectionOptions,
): Promise<DecreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const guard = protection(snap, p, "reduce");
  const debtAtInclusion = bump(position.debt, ACCRUAL_BUFFER_BPS);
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
    // The account pays skate9's fee from what's left once the debt is repaid.
    if (minLoanOut - saleFee(minLoanOut, fair, guard.tradeFee, guard.up) < debtAtInclusion) throw new Error("Collateral no longer covers the debt");
    const skateFee = saleFee(expectedOut, fair, guard.tradeFee, guard.up);
    return {
      args: {
        repayShares: position.borrowShares,
        collateralToSell: maxUint256,
        minLoanOut,
        minPriceX36,
        deadline: guard.deadline,
        withdrawRest: false,
        routeIn: position.collateral,
      },
      preview: {
        collateral: 0n,
        debt: 0n,
        swapCost: fair - expectedOut,
        worstCaseSwapCost: fair - minLoanOut,
        oracleDeviationBps,
        maxLossBps,
        metrics: zero,
        ...(skateFee > 0n && { skateFee }),
      },
      closes: true,
    };
  }

  // What the sale must bring back: the debt, plus skate9's fee on the sale, which the account pays from it. The fee is
  // on the oracle value of what's sold when that's more than the proceeds, so size it on what's about to be sold
  // (with the slippage buffer and a bp to spare).
  let needed = grossOfTradeFee(debtAtInclusion, guard.tradeFee, guard.up);
  let sellExact = await quoter.quoteIn(m.pool, m.collateral.address, needed);
  if (guard.tradeFee > 0n) {
    const selling = collateralValue(bump(sellExact, guard.slip + 1n), snap.oraclePrice);
    const covered = debtAtInclusion + saleFee(needed, selling, guard.tradeFee, guard.up);
    if (covered > needed) {
      needed = covered;
      sellExact = await quoter.quoteIn(m.pool, m.collateral.address, needed);
    }
  }
  // Refuse if the collateral the pool wants for that is too far above its oracle value.
  const oracleDeviationBps = assertWithinOracle(
    mulDivUp(needed, ORACLE_PRICE_SCALE, snap.oraclePrice),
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
  const expectedOut = oracleMin > needed ? await quoter.quote(m.pool, m.collateral.address, collateralToSell) : oracleMin;
  const { minOut: minLoanOut, minPriceX36 } = swapBounds(snap, "sellCollateral", collateralToSell, needed, expectedOut, maxLossBps);
  // The rest comes back as the asset, less skate9's fee on it in the asset.
  const rest = position.collateral - collateralToSell;
  const skateFee =
    saleFee(needed, sold, guard.tradeFee, guard.up) + collateralValue(tradeFee(rest, guard.tradeFee, guard.up), snap.oraclePrice);
  return {
    args: {
      repayShares: position.borrowShares,
      collateralToSell,
      minLoanOut,
      minPriceX36,
      deadline: guard.deadline,
      withdrawRest: true,
      routeIn: collateralToSell,
    },
    preview: {
      collateral: 0n,
      debt: 0n,
      // The swap's USDG beyond what it must bring back returns to the wallet, so only the fill below oracle value is
      // a cost.
      swapCost: collateralValue(sellExact, snap.oraclePrice) - needed,
      worstCaseSwapCost: sold - minLoanOut,
      oracleDeviationBps,
      maxLossBps,
      metrics: zero,
      ...(skateFee > 0n && { skateFee }),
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
 * trades from the oracle, and on a stale price. Repaying is free; in a skate9 account, the collateral coming back pays
 * skate9's fee (`tradeFeeBps`) in the asset.
 */
export function planRepayClose(p: {
  /** A market with no price works too: the close needs none. The fee then has no USDG value to show. */
  snap: AnyMarketSnapshot;
  position: UserPosition;
  tradeFeeBps?: number;
  /** As in ProtectionOptions: the holder's account version, which rounds the fee. */
  accountVersion?: AccountVersion;
}): RepayPlan {
  const { snap, position } = p;
  if (position.collateral === 0n && position.borrowShares === 0n) throw new Error("No position to close");
  const owes = position.borrowShares > 0n;
  const taken = tradeFee(position.collateral, p.tradeFeeBps ?? 0, feeRoundsUp(p.accountVersion ?? snap.accountVersion));
  const price = isPriced(snap) ? snap.oraclePrice : 0n;
  const skateFee = collateralValue(taken, price);
  return {
    args: {
      // The debt with an accrual buffer.
      pull: owes ? bump(position.debt, ACCRUAL_BUFFER_BPS) : 0n,
      // The adapter reads the position's share balance when the bundle runs, so no dust is left behind.
      repayShares: owes ? maxUint256 : 0n,
      withdrawCollateral: position.collateral > 0n ? maxUint256 : 0n,
    },
    preview: {
      collateral: 0n,
      debt: 0n,
      ...noSwap,
      metrics: positionMetrics(snap.market, { collateral: 0n, debt: 0n }, price),
      ...(skateFee > 0n && { skateFee }),
    },
    returned: position.collateral - taken,
    closes: true,
  };
}

/**
 * Plan a partial repay from the wallet, no swap: burn the borrow shares `repayAssets` USDG covers and keep all the
 * collateral, so leverage drops. Shares are sized a little under the USDG pulled, so interest accrued before inclusion
 * is covered; the rest comes back. `repayAssets` at or above the debt clears it all (the collateral still stays).
 * Repaying is free of skate9's fee.
 */
export function planRepay(p: { snap: MarketSnapshot; position: UserPosition; repayAssets: bigint }): RepayPlan {
  const { position, repayAssets } = p;
  const snap = requirePrice(p.snap);
  if (repayAssets <= 0n) throw new Error("Nothing to repay");
  if (position.borrowShares === 0n) throw new Error("No debt to repay");
  const all = repayAssets >= position.debt;
  const pull = all ? bump(position.debt, ACCRUAL_BUFFER_BPS) : repayAssets;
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

/** How far (WAD) under the point trims start a planned LTV stays, so a small price move doesn't trim it. */
export const TRIM_LINE_MARGIN = 5_000_000_000_000_000n; // 0.5 LTV points

/**
 * Plan a withdrawal through the account with no sale and no repay: the most collateral that keeps the position at or
 * under `targetLtv` (WAD, under the LLTV, and TRIM_LINE_MARGIN under the trim line) at the oracle price, with interest
 * accrued before inclusion covered. Send it with accountRepayTx (a withdraw-only repay). It is one round of the exit
 * for when a sale through the account is refused (an oracle frozen far above the market): withdraw, sell from the
 * wallet, repay with planRepay, again. A round that landed in the trim band would be trimmed for the trim fee, and the
 * account doesn't stop it, so this does. The collateral coming out pays skate9's fee in the asset (`tradeFeeBps`).
 * Everything comes out once there's no debt.
 */
export function planWithdraw(p: {
  snap: MarketSnapshot;
  position: UserPosition;
  targetLtv: bigint;
  tradeFeeBps?: number;
  /** As in ProtectionOptions: the holder's account version, which rounds the fee. */
  accountVersion?: AccountVersion;
}): RepayPlan {
  const { snap, position, targetLtv } = p;
  if (targetLtv <= 0n || targetLtv >= snap.market.params.lltv) throw new Error(`Invalid target LTV: ${targetLtv}`);
  if (position.collateral === 0n) throw new Error("Nothing to withdraw");
  requirePrice(snap);
  const owes = position.borrowShares > 0n;
  if (owes && snap.trimsUnknown) throw new Error("Couldn't read this market's trims. Try again.");
  if (owes && snap.trims && targetLtv >= snap.trims.preLltv - TRIM_LINE_MARGIN) {
    throw new Error("Target LTV is too close to the trim line");
  }
  let taken = position.collateral;
  if (owes) {
    // The least collateral whose oracle value (rounded down, as Morpho values it) keeps the debt, with its buffer, at
    // or under the target.
    const owed = bump(position.debt, ACCRUAL_BUFFER_BPS);
    const value = mulDivUp(owed, WAD, targetLtv);
    const keep = mulDivUp(value, ORACLE_PRICE_SCALE, snap.oraclePrice);
    if (keep >= position.collateral) throw new Error("Nothing to withdraw: the position is already at that LTV");
    taken = position.collateral - keep;
  }
  const fee = tradeFee(taken, p.tradeFeeBps ?? 0, feeRoundsUp(p.accountVersion ?? snap.accountVersion));
  const skateFee = collateralValue(fee, snap.oraclePrice);
  const collateral = position.collateral - taken;
  return {
    args: { pull: 0n, repayShares: 0n, withdrawCollateral: owes ? taken : maxUint256 },
    preview: {
      collateral,
      debt: position.debt,
      ...noSwap,
      metrics: positionMetrics(snap.market, { collateral, debt: position.debt }, snap.oraclePrice),
      ...(skateFee > 0n && { skateFee }),
    },
    returned: taken - fee,
    closes: !owes,
  };
}

/** A whole-position sale on a market with no price (planUnpricedClose). */
export interface UnpricedClosePlan {
  /**
   * reduce's arguments for accountReduceTx (with `maxLossBps`), or buildDeleverageBundle's for a wallet: every unit of
   * collateral and every share, the route held per unit to `minOut` over `sold` (`minPriceX36`).
   */
  args: DeleverageArgs;
  /**
   * The account's oracle tolerance: it applies only if the oracle prices the sale again by the time it lands, so it's
   * the widest an account takes. The quote's floor is the bound either way.
   */
  maxLossBps: number;
  /** Collateral the route sells: the position, less skate9's fee in collateral where the account takes it so. */
  sold: bigint;
  /** skate9's fee in collateral (an account from v9 takes it so when it can't price the sale; 0 otherwise). */
  feeCollateral: bigint;
  /** skate9's fee from the proceeds (accounts before v9), at the expected fill. */
  feeLoan: bigint;
  /** Loan token the quote gives for `sold`, and the least the sale may bring (the quote less slippage). */
  expectedOut: bigint;
  minOut: bigint;
  /** The debt the sale repays, with interest to the snapshot's time. */
  debt: bigint;
  /** Loan token back to the wallet once the debt is repaid: expected, and at least. */
  returned: bigint;
  minReturned: bigint;
  closes: true;
}

/**
 * Plan selling the whole position on a market whose oracle or feed can't price it (2026-10-29 final F-01). An account
 * from v9 that can't price a sale takes skate9's fee in collateral, on all of it, before the route runs
 * (SkateAccount.reduce with fair == 0), and checks only that the proceeds cover the debt; older accounts take theirs
 * from the proceeds, and a wallet pays none. So the quote is the only bound: the route's per-unit floor is the quote
 * less slippage over what it sells, and it settles the router's balance as any whole close does (sweep the router to
 * the wallet first: readRouterCollateral, sweepRouterTx). Send it with accountReduceTx(ctx, plan.args, plan.maxLossBps),
 * or buildDeleverageBundle for a wallet. Refuses a priced snapshot (planClose is the one, bounded by the oracle too), a
 * vault market (its router has no per-unit floor) and a sale that wouldn't cover the debt: those close by repaying
 * from the wallet (planRepayClose).
 */
export async function planUnpricedClose(p: {
  snap: UnpricedMarketSnapshot;
  position: UserPosition;
  quoter: Quoter;
  /** Slippage limit against the quote, in bps (default 30). */
  slippageBps?: number;
  /** Seconds from the snapshot's block time until the sale expires (default 600). */
  deadlineSeconds?: number;
  /** As in ProtectionOptions: the holder's fee (0, the default, for the wallet) and account version. */
  tradeFeeBps?: number;
  accountVersion?: AccountVersion;
}): Promise<UnpricedClosePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  if (isPriced(snap as AnyMarketSnapshot)) throw new Error(`${m.symbol} has a price: plan its sale with planClose.`);
  if (m.vault) throw new Error(`${m.symbol} can't be sold without a price. Close by repaying from your wallet.`);
  if (position.borrowShares === 0n) throw new Error("Nothing owed: take the collateral back instead.");
  if (position.collateral === 0n) throw new Error("No collateral to sell");
  const { slippageBps, deadlineSeconds, tradeFeeBps } = protectionInputs(p);
  const fee = BigInt(tradeFeeBps);
  const version = p.accountVersion ?? snap.accountVersion;
  const inCollateral = fee > 0n && (version ?? 0) >= 9;
  const feeCollateral = inCollateral ? tradeFee(position.collateral, fee, true) : 0n;
  const sold = position.collateral - feeCollateral;
  const fromProceeds = (out: bigint) => (inCollateral ? 0n : tradeFee(out, fee, feeRoundsUp(version)));
  const expectedOut = await quoter.quote(m.pool, m.collateral.address, sold);
  const minOut = trim(expectedOut, BigInt(slippageBps));
  if (minOut - fromProceeds(minOut) < bump(position.debt, ACCRUAL_BUFFER_BPS)) {
    throw new Error("The sale wouldn't cover the debt. Close by repaying from your wallet.");
  }
  const minPriceX36 = (minOut * ORACLE_PRICE_SCALE) / sold;
  if (minPriceX36 === 0n) throw new Error("Swap has no price floor");
  return {
    args: {
      repayShares: position.borrowShares,
      collateralToSell: maxUint256,
      minLoanOut: minOut,
      minPriceX36,
      deadline: snap.timestamp + BigInt(deadlineSeconds),
      withdrawRest: false,
      routeIn: sold,
    },
    maxLossBps: MAX_SELL_TOLERANCE_BPS,
    sold,
    feeCollateral,
    feeLoan: fromProceeds(expectedOut),
    expectedOut,
    minOut,
    debt: position.debt,
    returned: expectedOut - fromProceeds(expectedOut) - position.debt,
    minReturned: minOut - fromProceeds(minOut) - position.debt,
    closes: true,
  };
}
