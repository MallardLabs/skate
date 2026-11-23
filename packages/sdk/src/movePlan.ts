/**
 * Moving a whole position from one market to another with the same collateral and loan token (account v12's
 * migrateMarket), e.g. from one curator's NVDA/USDG market to another's: for a better rate, or because the market it's
 * on is closing. Pure: the planner reads nothing but the quotes it asks for, and builds no transaction (account.ts's
 * accountMigrateMarketTx sends the plan).
 *
 * The move flash-borrows the debt on `from`, repays it, takes the collateral, and supplies it on `to`, borrowing there
 * what the flash loan still needs. A target with a lower LLTV may need the debt paid down first: with the wallet's loan
 * token (`pullLoan`), more of the wallet's collateral (`pullCollateral`), or a sale of some collateral on the way
 * (`sell`), which pays skate9's sale fee as a reduce does.
 */
import { type Address } from "viem";
import type { MarketParams, SkateMarket } from "./deployments";
import { BPS, collateralValue, mulDivUp, ORACLE_PRICE_SCALE, WAD } from "./math";
import { grossOfTradeFee, OPEN_LTV_MARGIN, poolFeeBps, protectionInputs, tradeFee, TRIM_LINE_MARGIN } from "./plan";
import { positionMetrics, type PositionMetrics } from "./position";
import { isPriced, type AnyMarketSnapshot, type MarketSnapshot, type UserPosition } from "./reads";
import {
  assertWithinOracle,
  MAX_SELL_TOLERANCE_BPS,
  oracleFloorX36,
  oracleMinOut,
  type Quoter,
} from "./swap";

/** Who holds the position that moves: the account itself (another of its markets), the owner's wallet, or the owner's account on an older skate9 version. */
export type MoveSource = "account" | "wallet" | "previous";

/**
 * How a move that would land too high on `to` gets under the target LTV: pay the debt down with the wallet's loan
 * token, add the wallet's collateral, or sell some collateral in the move. "auto" (the default) takes the wallet's loan
 * token, then its collateral, if it has enough of either, and sells otherwise.
 */
export type MoveFitChoice = "auto" | "walletLoan" | "walletCollateral" | "sell";

/** How the plan fits: "none" when the position lands under the target as it is. */
export type MoveFit = "none" | "walletLoan" | "walletCollateral" | "sell";

/**
 * Why a planned move can't go now, for the UI to say: `to` isn't listed (a move in reverts MarketNotListed), it hasn't
 * the loan token to lend what the move borrows there, or the wallet hasn't what the chosen fit pulls from it.
 */
export type MoveBlock = "unlisted" | "liquidity" | "wallet";

/** How far under the line a move may land (the trim line, or the LLTV without trims) the default target sits: 5 LTV points. */
export const MOVE_LTV_HEADROOM = 5n * 10n ** 16n;

/**
 * The LTV (WAD) a position on `to` may not pass: the line where its trims start, less TRIM_LINE_MARGIN, which the
 * factory's checkLtv holds a move to; the LLTV without trims.
 */
export function moveLine(to: Pick<MarketSnapshot, "market" | "trims">): bigint {
  const lltv = to.market.params.lltv;
  if (!to.trims) return lltv;
  const pre = to.trims.preLltv > TRIM_LINE_MARGIN ? to.trims.preLltv - TRIM_LINE_MARGIN : 0n;
  return pre < lltv ? pre : lltv;
}

/** The highest LTV (WAD) a move aims for by default: MOVE_LTV_HEADROOM under moveLine. */
export function moveCeiling(to: Pick<MarketSnapshot, "market" | "trims">): bigint {
  const line = moveLine(to);
  return line > MOVE_LTV_HEADROOM ? line - MOVE_LTV_HEADROOM : 0n;
}

/** Interest buffer on the debt (bps), for what accrues between the plan and the move landing. */
const ACCRUAL_BUFFER_BPS = 5n;
const bump = (x: bigint, bps: bigint) => (x * (BPS + bps) + BPS - 1n) / BPS;
const trim = (x: bigint, bps: bigint) => (x * (BPS - bps)) / BPS;
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const ltvOf = (debt: bigint, value: bigint) => (debt <= 0n ? 0n : value === 0n ? WAD * 1000n : mulDivUp(debt, WAD, value));

/** One side of a move, for the before -> after view. */
export interface MoveSide {
  market: SkateMarket;
  collateral: bigint;
  /** Loan token owed, with interest to the snapshot's time. */
  debt: bigint;
  /** Null when the market has no price to value it by. */
  metrics: PositionMetrics | null;
  /** The market's LLTV, as a fraction. */
  lltv: number;
  /** The market's borrow APY now. */
  borrowApy: number;
  /** The LTV (WAD) trims start at on this market, or null without trims. */
  trimsAt: bigint | null;
}

/** The sale a move makes, when it sells. */
export interface MoveSale {
  /** Collateral sold (the plan's `sell`). */
  sold: bigint;
  /** Collateral the route gets: `sold`, less skate9's fee in collateral when the oracle can't price the sale. */
  routeIn: bigint;
  /** Loan token the quote gives, and the least the sale may bring (minLoanOut). */
  expectedOut: bigint;
  minOut: bigint;
  /** The oracle value of what's sold (0 without a price). */
  fair: bigint;
  /** How far the quote is under the oracle value, in bps (0 without a price). */
  oracleDeviationBps: number;
}

export interface MovePlan {
  /** What accountMigrateMarketTx sends (with the route it builds from them). */
  args: {
    pullLoan: bigint;
    pullCollateral: bigint;
    sell: bigint;
    minLoanOut: bigint;
    /** The route's per-unit floor (1e36), from the oracle limit; from the quote without a price. */
    minPriceX36: bigint;
    /** What the account sends the route: `sell`, less a fee taken in collateral. 0 without a sale. */
    routeIn: bigint;
    maxOracleDeviationBps: number;
    /** The LTV ceiling (WAD) the account holds the move to on `to`: the worst landing plus OPEN_LTV_MARGIN, at most moveLine. */
    maxLtv: bigint;
    /** The fee cap: `to`'s fee when the move pays one (from the wallet, or with a sale), else 0. */
    maxFeeBps: number;
    deadline: bigint;
  };
  /** The fit the plan took. */
  fit: MoveFit;
  /** The LTV (WAD) the plan lands at, or under, on `to`. */
  targetLtv: bigint;
  /** What the owner's wallet must approve the account to pull first (none when the plan pulls nothing). */
  approvals: { token: Address; amount: bigint }[];
  fees: {
    /** skate9's one-time fee on a position from the wallet, in collateral. */
    walletFee: bigint;
    /** The sale's fee in the loan token (at the expected fill), and in collateral when the oracle can't price it. */
    saleFee: bigint;
    saleFeeCollateral: bigint;
    /** All of it in the loan token at the oracle price (null without one). */
    total: bigint | null;
  };
  sale: MoveSale | null;
  /** The position that moves, on `from`. */
  before: MoveSide;
  /** The account's own position on `to` before the move (`existing`), or null without one. */
  existing: MoveSide | null;
  /** On `to`, at the expected fill: the moved position merged with `existing`. */
  after: MoveSide;
  /**
   * Loan token the move borrows on `to` (at the expected fill): what `to` must have to lend. Loan token past what the
   * flash loan needs (a pull or a sale beyond the moved debt) borrows nothing and pays `existing`'s debt down instead.
   */
  borrows: bigint;
  /** Why it can't go now (the UI says so and offers nothing to confirm), or null. */
  blocked: MoveBlock | null;
}

export interface MovePlanInput {
  /** The market the position is on now. It needn't be listed, nor priced when `to` is. */
  from: AnyMarketSnapshot;
  /** The market it moves to: same collateral and loan token. */
  to: AnyMarketSnapshot;
  /** The position on `from`: all of it moves. */
  position: UserPosition;
  source: MoveSource;
  /**
   * The account's own position on `to` now, if it has one. The move lands on top of it: the account holds one
   * position per market, so the target LTV, the ceiling and the trim line apply to the two merged, and loan token past
   * what the flash loan needs (`pullLoan`, a sale's proceeds) pays its debt down. Absent or empty: none.
   */
  existing?: UserPosition;
  /**
   * The LTV (WAD) the merged position lands at or under. Default: where it lands as it is, or moveCeiling(to) when
   * that's higher (or `existing`'s own LTV, when that's already past the ceiling: the move needn't pay down more than
   * it adds, never past moveLine). At most moveLine(to). Without a price on `to` the move must clear the debt (both
   * positions'), so it's 0 there.
   */
  targetLtv?: bigint;
  fit?: MoveFitChoice;
  /** The owner's wallet balances the fit may pull. Without them the plan pulls what it needs unchecked ("auto": sells). */
  wallet?: { loan: bigint; collateral: bigint };
  /** Quotes for a sale (marketQuoter). Needed only when the plan sells. */
  quoter?: Quoter;
  /** skate9's fee on `to`, in bps. Default: `to.tradeFeeBps`. */
  feeBps?: number;
  /** Slippage limit against the quote (default 30) and how far under the oracle the quote may sit (default 150). */
  slippageBps?: number;
  maxOracleDeviationBps?: number;
  /** Seconds from `to`'s block time until the move expires (default 600). */
  deadlineSeconds?: number;
}

const sameAddress = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
const samePair = (a: MarketParams, b: MarketParams) =>
  sameAddress(a.collateralToken, b.collateralToken) && sameAddress(a.loanToken, b.loanToken);

function side(snap: AnyMarketSnapshot, collateral: bigint, debt: bigint, price: bigint | null): MoveSide {
  return {
    market: snap.market,
    collateral,
    debt,
    metrics: price ? positionMetrics(snap.market, { collateral, debt }, price) : null,
    lltv: Number(snap.market.params.lltv) / 1e18,
    borrowApy: snap.borrowApy,
    trimsAt: snap.trims?.preLltv ?? null,
  };
}

/**
 * Plan moving `position` from `from` to `to`: what to pull from the wallet or sell so it lands at or under the target
 * LTV, the account's bounds, and before -> after for the UI. A sale is sized as small as lands it there: D' = D + fee
 * - pullLoan - received <= t * value(C'), with C' = C - walletFee + pullCollateral - sell, the fee on the more of the
 * proceeds and the oracle value sold (rounded up), and the proceeds at their minimum (the quote less slippage, never
 * under the oracle limit). Without a price on `to` the fee is taken in collateral and the move must clear the debt.
 * Throws on markets that don't pair, a move of the account's position onto itself, a target past moveLine, unread
 * trims on `to`, a quote too far under the oracle (PriceDeviationError), or a position no sale can fit.
 */
export async function planMoveMarket(p: MovePlanInput): Promise<MovePlan> {
  const { from, to, position, source } = p;
  const m = to.market;
  if (!samePair(from.market.params, m.params)) throw new Error("These markets don't take the same collateral and loan token");
  if (source === "account" && from.market.id.toLowerCase() === m.id.toLowerCase()) throw new Error("The position is already on this market");
  if (position.collateral === 0n) throw new Error("No position to move");
  if (to.trimsUnknown) throw new Error("Couldn't read this market's trims. Try again.");
  const { slippageBps, maxDeviationBps, deadlineSeconds, tradeFeeBps } = protectionInputs({
    slippageBps: p.slippageBps,
    maxOracleDeviationBps: p.maxOracleDeviationBps,
    deadlineSeconds: p.deadlineSeconds,
    tradeFeeBps: p.feeBps ?? to.tradeFeeBps,
  });
  const tol = maxDeviationBps + slippageBps;
  if (tol > MAX_SELL_TOLERANCE_BPS) {
    throw new Error(`Invalid maxOracleDeviationBps: ${maxDeviationBps} plus ${slippageBps} slippage is past ${MAX_SELL_TOLERANCE_BPS} bps`);
  }
  const slip = BigInt(slippageBps);
  const f = BigInt(tradeFeeBps);
  const deadline = to.timestamp + BigInt(deadlineSeconds);
  const priced = isPriced(to);
  const P = priced ? (to as MarketSnapshot).oraclePrice : null;
  const fromPrice = isPriced(from) ? from.oraclePrice : P;
  const line = moveLine(to);

  const C = position.collateral;
  const D0 = position.borrowShares > 0n ? position.debt : 0n;
  const Dbuf = D0 > 0n ? bump(D0, ACCRUAL_BUFFER_BPS) : 0n;
  // v12 rounds skate9's fee up.
  const walletFee = source === "wallet" ? tradeFee(C, f, true) : 0n;
  const kept = C - walletFee;
  const value = (c: bigint) => (P ? collateralValue(c, P) : 0n);
  // The account's position on `to` already: the move merges into it.
  const Ce = p.existing?.collateral ?? 0n;
  const De = p.existing && p.existing.borrowShares > 0n ? p.existing.debt : 0n;
  const DeBuf = De > 0n ? bump(De, ACCRUAL_BUFFER_BPS) : 0n;
  /** The merged debt with each part's interest buffer, and the merged collateral before any fit. */
  const owed = Dbuf + DeBuf;
  const held = kept + Ce;

  // Where it lands with no help, and the target.
  const landing = ltvOf(owed, value(held));
  let t: bigint;
  if (!priced) t = 0n;
  else if (p.targetLtv !== undefined) {
    if (p.targetLtv < 0n || p.targetLtv > line) throw new Error("Target LTV is past this market's limit");
    t = p.targetLtv;
  } else {
    const ceiling = moveCeiling(to);
    // A position already past the ceiling on `to` sets the bar (never past the line): the move isn't a de-risk of it.
    const there = DeBuf > 0n ? ltvOf(DeBuf, value(Ce)) : 0n;
    const roof = there > ceiling ? (there < line ? there : line) : ceiling;
    t = landing < roof ? landing : roof;
  }
  /** Whether debt `d` on collateral `c` sits at or under the target. */
  const fits = (d: bigint, c: bigint) => d <= 0n || (priced && d * WAD <= value(c) * t);

  let fit: MoveFit = "none";
  let pullLoan = 0n;
  let pullCollateral = 0n;
  let sale: MoveSale | null = null;
  let saleFeeLoan = 0n;
  let saleFeeCollateral = 0n;
  let minPriceX36 = 0n;
  let blocked: MoveBlock | null = null;

  if (!fits(owed, held)) {
    // The loan token to pay down, and the collateral to add, for each wallet fit.
    const loanNeeded = priced ? owed - (value(held) * t) / WAD : owed;
    let collateralNeeded: bigint | null = null;
    if (priced && t > 0n) {
      const c = mulDivUp(mulDivUp(owed, WAD, t), ORACLE_PRICE_SCALE, P!);
      let add = c > held ? c - held : 0n;
      while (!fits(owed, held + add)) add += 1n;
      collateralNeeded = add;
    }
    const choice = p.fit ?? "auto";
    const has = (k: "loan" | "collateral", amount: bigint) => !p.wallet || p.wallet[k] >= amount;
    let chosen: Exclude<MoveFit, "none">;
    if (choice === "auto") {
      if (p.wallet && has("loan", loanNeeded)) chosen = "walletLoan";
      else if (p.wallet && collateralNeeded !== null && has("collateral", collateralNeeded)) chosen = "walletCollateral";
      else chosen = "sell";
    } else chosen = choice;

    fit = chosen;
    if (chosen === "walletLoan") {
      pullLoan = loanNeeded;
      if (!has("loan", pullLoan)) blocked = "wallet";
    } else if (chosen === "walletCollateral") {
      if (collateralNeeded === null) throw new Error("Adding collateral can't clear the debt. Pay it down or sell instead.");
      pullCollateral = collateralNeeded;
      if (!has("collateral", pullCollateral)) blocked = "wallet";
    } else {
      if (!p.quoter) throw new Error("A move that sells needs a quoter");
      // Only the moved collateral can be sold; what's left counts with `existing`'s toward the LTV.
      const s = priced
        ? await sizePricedSale({ to: to as MarketSnapshot, quoter: p.quoter, available: kept, held, owed, t, f, slip, maxDeviationBps, tol })
        : await sizeUnpricedSale({ to, quoter: p.quoter, available: kept, owed, f, slip });
      sale = s.sale;
      saleFeeLoan = s.feeLoan;
      saleFeeCollateral = s.feeCollateral;
      minPriceX36 = s.minPriceX36;
    }
  }

  const sell = sale?.sold ?? 0n;
  const collateralAfter = held + pullCollateral - sell;
  // At the expected fill, from the debt now: what the move borrows on `to`, or (negative) the loan token left over,
  // which pays `existing`'s debt down; anything past that goes back to the owner.
  const net = sale ? sale.expectedOut - saleFeeLoan : 0n;
  const moved = D0 - pullLoan - net;
  const borrows = moved > 0n ? moved : 0n;
  const merged = De + moved;
  const debtAfter = merged > 0n ? merged : 0n;
  // The worst landing: the debts with their buffers, the sale at its minimum.
  const worstNet = sale ? sale.minOut - (priced ? tradeFee(max(sale.minOut, sale.fair), f, true) : 0n) : 0n;
  const worstDebt = owed - pullLoan - worstNet;
  const worst = priced ? ltvOf(worstDebt, value(collateralAfter)) : 0n;
  const ceiling = worst + OPEN_LTV_MARGIN;
  const maxLtv = ceiling < line ? ceiling : line;

  if (to.openCheck === "unlisted") blocked = "unlisted";
  else if (!blocked && borrows > to.liquidity) blocked = "liquidity";

  const approvals: MovePlan["approvals"] = [];
  if (pullLoan > 0n) approvals.push({ token: m.loan.address, amount: pullLoan });
  if (pullCollateral > 0n) approvals.push({ token: m.collateral.address, amount: pullCollateral });
  const paysFee = walletFee > 0n || sell > 0n;
  const feeValue = (c: bigint) => (P ? collateralValue(c, P) : null);
  const walletFeeValue = feeValue(walletFee + saleFeeCollateral);

  return {
    args: {
      pullLoan,
      pullCollateral,
      sell,
      minLoanOut: sale?.minOut ?? 0n,
      minPriceX36,
      routeIn: sale?.routeIn ?? 0n,
      maxOracleDeviationBps: sale ? (priced ? tol : MAX_SELL_TOLERANCE_BPS) : 0,
      maxLtv,
      maxFeeBps: paysFee ? tradeFeeBps : 0,
      deadline,
    },
    fit,
    targetLtv: t,
    approvals,
    fees: {
      walletFee,
      saleFee: saleFeeLoan,
      saleFeeCollateral,
      total: walletFeeValue === null ? null : walletFeeValue + saleFeeLoan,
    },
    sale,
    before: side(from, C, D0, fromPrice),
    existing: Ce > 0n || De > 0n ? side(to, Ce, De, P) : null,
    after: side(to, collateralAfter, debtAfter, P),
    borrows,
    blocked,
  };
}

interface SaleSize {
  sale: MoveSale;
  feeLoan: bigint;
  feeCollateral: bigint;
  minPriceX36: bigint;
}

/** Most quotes a sale's sizing takes before it gives up. */
const MAX_QUOTES = 12;

/**
 * The smallest sale, at `to`'s oracle price, after which the merged debt (with its buffers, less the sale's least
 * proceeds net of skate9's fee) sits at or under `t` of the merged collateral left: (owed - net(S)) <= t * value(held -
 * S). At most the moved collateral (`available`) can be sold. Sized in closed form at the fill ratio the last quote
 * gave, then checked against a fresh quote, until it holds.
 */
async function sizePricedSale(a: {
  to: MarketSnapshot;
  quoter: Quoter;
  available: bigint;
  held: bigint;
  owed: bigint;
  t: bigint;
  f: bigint;
  slip: bigint;
  maxDeviationBps: number;
  tol: number;
}): Promise<SaleSize> {
  const { to, quoter, available, held, owed, t, f, slip, maxDeviationBps, tol } = a;
  const m = to.market;
  const P = to.oraclePrice;
  const fWad = f * 10n ** 14n;
  // The sale fills at r of the oracle value (WAD): estimate it from the pool's fee and the slippage first.
  let r = ((BPS - poolFeeBps(to) - slip) * WAD) / BPS;
  const size = (ratio: bigint) => {
    // S·P >= (owed - t·V) / (r - f - t)
    const room = ratio - fWad - t;
    if (room <= 0n) throw new Error("No sale can fit this position here. Pay the debt down from your wallet.");
    const num = owed * WAD - collateralValue(held, P) * t;
    if (num <= 0n) return 1n;
    return mulDivUp(mulDivUp(num, 1n, room), ORACLE_PRICE_SCALE, P);
  };
  const evaluate = async (S: bigint) => {
    const expectedOut = await quoter.quote(m.pool, m.collateral.address, S);
    const fair = collateralValue(S, P);
    const oracleDeviationBps = assertWithinOracle(fair, expectedOut, "received", maxDeviationBps);
    const minOut = max(trim(expectedOut, slip), oracleMinOut(S, P, "sellCollateral", tol));
    const net = minOut - tradeFee(max(minOut, fair), f, true);
    const left = held - S;
    const debt = owed - net;
    const ok = debt <= 0n || debt * WAD <= collateralValue(left, P) * t;
    return { ok, expectedOut, fair, minOut, oracleDeviationBps, ratio: fair > 0n ? (minOut * WAD) / fair : 0n };
  };

  let S = size(r);
  let best: { S: bigint; e: Awaited<ReturnType<typeof evaluate>> } | null = null;
  for (let i = 0; i < MAX_QUOTES; i++) {
    if (S >= available) throw new Error("No sale can fit this position here. Pay the debt down from your wallet.");
    const e = await evaluate(S);
    if (e.ok && (!best || S < best.S)) best = { S, e };
    r = e.ratio;
    const next = size(r);
    if (e.ok) {
      // Holds: try the smaller size the fill ratio here gives, once, and keep whichever holds.
      if (next >= S || (best && next >= best.S)) break;
      S = next;
      continue;
    }
    // Short: the closed form at this fill ratio, at least a step up.
    const step = S / 10_000n + 1n;
    S = next > S + step ? next : S + step;
    if (best && S >= best.S) break;
  }
  if (!best) throw new Error("Couldn't size the sale. Try again, or pay the debt down from your wallet.");
  const e = best.e;
  return {
    sale: {
      sold: best.S,
      routeIn: best.S,
      expectedOut: e.expectedOut,
      minOut: e.minOut,
      fair: e.fair,
      oracleDeviationBps: e.oracleDeviationBps,
    },
    feeLoan: tradeFee(max(e.expectedOut, e.fair), f, true),
    feeCollateral: 0n,
    minPriceX36: oracleFloorX36(P, "sellCollateral", tol),
  };
}

/**
 * Without a price on `to`, the account takes skate9's fee in collateral and checks only that the proceeds reach
 * `minLoanOut`, and the LTV check passes only with no debt: sell enough that the quote less slippage clears the debt
 * (both positions', with their buffers). The route's per-unit floor is that minimum over what it sells.
 */
async function sizeUnpricedSale(a: {
  to: AnyMarketSnapshot;
  quoter: Quoter;
  available: bigint;
  owed: bigint;
  f: bigint;
  slip: bigint;
}): Promise<SaleSize> {
  const { to, quoter, available, owed, f, slip } = a;
  const m = to.market;
  if (m.vault) throw new Error(`${m.symbol} can't be sold without a price. Pay the debt down from your wallet.`);
  const wanted = (owed * BPS + BPS - slip - 1n) / (BPS - slip);
  let routeIn = await quoter.quoteIn(m.pool, m.collateral.address, wanted);
  for (let i = 0; i < MAX_QUOTES; i++) {
    const S = grossOfTradeFee(routeIn, f, true);
    if (S >= available) throw new Error("No sale can fit this position here. Pay the debt down from your wallet.");
    const feeCollateral = tradeFee(S, f, true);
    const expectedOut = await quoter.quote(m.pool, m.collateral.address, S - feeCollateral);
    const minOut = trim(expectedOut, slip);
    if (minOut >= owed) {
      const minPriceX36 = (minOut * ORACLE_PRICE_SCALE) / (S - feeCollateral);
      if (minPriceX36 === 0n) throw new Error("Swap has no price floor");
      return {
        sale: { sold: S, routeIn: S - feeCollateral, expectedOut, minOut, fair: 0n, oracleDeviationBps: 0 },
        feeLoan: 0n,
        feeCollateral,
        minPriceX36,
      };
    }
    routeIn += routeIn / 1_000n + 1n;
  }
  throw new Error("Couldn't size the sale. Try again, or pay the debt down from your wallet.");
}

/* SUGGESTING A MOVE */

/** By default a cheaper market is worth a nudge when it borrows at least this much lower (1 percentage point). */
export const MOVE_HINT_MIN_SAVING = 0.01;
/** By default a pay-down up to this share of the debt still counts as fitting for a cheaper-rate nudge (10%). */
export const MOVE_HINT_MAX_PAYDOWN = 0.1;

/**
 * What a move from `from` to `to` needs paid down, with nothing sold: the loan token that lands the position, merged
 * with the account's `existing` one on `to`, at moveCeiling(to) (0 when it lands under it as it is). Null when `to` has
 * no price. Pure and quote-free, for nudges.
 */
export function movePayDown(p: {
  to: AnyMarketSnapshot;
  position: UserPosition;
  existing?: UserPosition;
  source?: MoveSource;
  feeBps?: number;
}): bigint | null {
  if (!isPriced(p.to)) return null;
  const buffered = (x?: UserPosition) => (x && x.borrowShares > 0n ? bump(x.debt, ACCRUAL_BUFFER_BPS) : 0n);
  const D = buffered(p.position) + buffered(p.existing);
  const fee = (p.source ?? "account") === "wallet" ? tradeFee(p.position.collateral, p.feeBps ?? p.to.tradeFeeBps, true) : 0n;
  const collateral = p.position.collateral - fee + (p.existing?.collateral ?? 0n);
  const allowed = (collateralValue(collateral, p.to.oraclePrice) * moveCeiling(p.to)) / WAD;
  return D > allowed ? D - allowed : 0n;
}

export interface MoveSuggestion {
  /** "delisted": `from` is closing; "cheaper": `to` borrows meaningfully cheaper. */
  reason: "delisted" | "cheaper";
  to: AnyMarketSnapshot;
  /** `from`'s borrow APY less `to`'s (negative when the move costs more, as a delisted market's best target may). */
  saving: number;
  /**
   * Loan token to pay down so it lands at moveCeiling(to), merged with any position the account holds there
   * (planMoveMarket can sell it instead); 0: none.
   */
  payDown: bigint;
  /** Whether `to` has the loan token to lend what the move borrows there. */
  liquid: boolean;
}

const listed = (s: AnyMarketSnapshot) => s.openCheck !== null && s.openCheck !== "unlisted" && s.openCheck !== "unknown";

/**
 * Whether to nudge the owner of `position` on `from` to move, and where: (a) `from` is delisted (its openCheck says
 * "unlisted"), to the listed target that needs the least paid down, then borrows cheapest, preferring one with the
 * liquidity; (b) a listed target borrows at least `minSaving` cheaper (default MOVE_HINT_MIN_SAVING) and the position
 * fits there with at most `maxPayDown` of its debt paid down (default MOVE_HINT_MAX_PAYDOWN), with the liquidity to
 * lend it, the cheapest first. `targets` are snapshots of moveTargets(d, from.market); others are skipped. `existing`
 * gives the account's own position on a target, which the move would merge into (its debt counts toward the fit and
 * the pay-down share). Null: no nudge. A position with no debt only hears about a delisting.
 */
export function suggestMove(p: {
  from: AnyMarketSnapshot;
  position: UserPosition;
  targets: readonly AnyMarketSnapshot[];
  /** The account's position on the target market with this id, if any. */
  existing?: (marketId: string) => UserPosition | null | undefined;
  source?: MoveSource;
  minSaving?: number;
  maxPayDown?: number;
}): MoveSuggestion | null {
  const { from, position } = p;
  if (position.collateral === 0n) return null;
  const candidates = p.targets
    .filter((t) => t.market.id.toLowerCase() !== from.market.id.toLowerCase() && samePair(t.market.params, from.market.params))
    .filter((t) => listed(t) && isPriced(t) && !t.trimsUnknown)
    .map((to): MoveSuggestion & { owed: bigint } => {
      const existing = p.existing?.(to.market.id) ?? undefined;
      const payDown = movePayDown({ to, position, existing, source: p.source })!;
      const debt = position.borrowShares > 0n ? position.debt : 0n;
      // A pay-down past the moved debt goes to `existing`'s: the move then borrows nothing.
      const borrows = debt > payDown ? debt - payDown : 0n;
      const owed = debt + (existing && existing.borrowShares > 0n ? existing.debt : 0n);
      return { reason: "cheaper", to, saving: from.borrowApy - to.borrowApy, payDown, liquid: borrows <= to.liquidity, owed };
    });
  const strip = ({ owed: _, ...s }: MoveSuggestion & { owed: bigint }): MoveSuggestion => s;
  if (from.openCheck === "unlisted") {
    const best = [...candidates].sort(
      (a, b) => Number(b.liquid) - Number(a.liquid) || (a.payDown < b.payDown ? -1 : a.payDown > b.payDown ? 1 : 0) || b.saving - a.saving,
    )[0];
    return best ? { ...strip(best), reason: "delisted" } : null;
  }
  if (position.borrowShares === 0n) return null;
  const minSaving = p.minSaving ?? MOVE_HINT_MIN_SAVING;
  const maxShare = p.maxPayDown ?? MOVE_HINT_MAX_PAYDOWN;
  const most = BigInt(Math.floor(maxShare * 1e6));
  const cheaper = candidates
    // A hair of slack for float rates: 9% less 8.5% is 0.49999…%.
    .filter((c) => c.saving >= minSaving - 1e-12 && c.liquid && c.payDown * 1_000_000n <= c.owed * most)
    .sort((a, b) => b.saving - a.saving);
  return cheaper[0] ? strip(cheaper[0]) : null;
}
