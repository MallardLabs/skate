/**
 * What skate9 earns, and what a user pays, under each fee route: a cut of borrowers' interest (live today) or an
 * upfront fee on each change in position size (open, add, reduce, close). Rates are decimals per year, fees in bps.
 *
 * An upfront fee on opening can come out of the deposit before it's levered ("first" loop) or be borrowed on top of
 * the last borrow and sent to skate9 ("last" loop). Either way the user's equity falls by the fee. Taken first, the
 * position is sized on what's left, so it loses leverage × fee of exposure. Taken last, the whole deposit is levered
 * and the fee joins the debt: the exposure the user picked stays whole, leverage ends a touch higher, and the
 * leverage × fee of extra debt accrues interest until close. The account already pays its interest cut this way (`_collectFeeByBorrowing`).
 * A fee on reducing or closing comes out of the proceeds, after the debt is repaid.
 */
import { perpCost } from "./compare";

export type FeePlacement = "first" | "last";

export interface FeeRoute {
  /** skate9's share of borrowers' interest, in bps, paid on top of it (1000 = 10%). */
  interestCutBps: number;
  /** Fee on the notional bought when opening or adding, in bps. */
  openFeeBps: number;
  /** Fee on the notional sold when reducing or closing, in bps. */
  closeFeeBps: number;
  /** Where the opening fee comes from. */
  placement: FeePlacement;
}

export const FEE_ROUTES = {
  /** Live on testnet since the account contract: 10% of interest, no trade fee. */
  interestCut: { interestCutBps: 1000, openFeeBps: 0, closeFeeBps: 0, placement: "last" },
  none: { interestCutBps: 0, openFeeBps: 0, closeFeeBps: 0, placement: "last" },
} as const satisfies Record<string, FeeRoute>;

/** An upfront fee of `bps` on each side, borrowed on the last loop when opening. */
export const upfrontRoute = (bps: number, placement: FeePlacement = "last", closeBps = bps): FeeRoute => ({
  interestCutBps: 0,
  openFeeBps: bps,
  closeFeeBps: closeBps,
  placement,
});

export interface FeeScenario {
  /** What the user deposits, in USD. */
  equityUsd: number;
  /** The leverage the user picks. */
  leverage: number;
  holdDays: number;
  borrowApr: number;
  /**
   * Pool fee + expected slippage per side, in bps of the notional (opened from USDG, closed to USDG), the same base
   * as the trade fee and compare.ts's loopCost.
   */
  swapCostBps: number;
  /** The asset's price change over the hold (0.2 = +20%). */
  assetMove?: number;
  /** The market's liquidation LTV (0.77 = 77%), for the distance to liquidation. */
  lltv?: number;
}

export interface FeeOutcome {
  /** Notional held after opening. */
  exposureUsd: number;
  debtUsd: number;
  /** Equity after opening: the deposit less the opening fee. */
  equityUsd: number;
  /** Leverage after opening, fee included. */
  leverage: number;
  ltv: number;
  /** How far the price can fall before liquidation (0.6 = 60%), or null without an LLTV. */
  liquidationDrop: number | null;
  /** Interest paid to lenders over the hold, on the fee too when it was borrowed. */
  interest: number;
  interestCut: number;
  openFee: number;
  closeFee: number;
  swaps: number;
  /** What skate9 earns from this position: cut + opening fee + closing fee. */
  revenue: number;
  /** Everything the user pays over the hold. */
  cost: number;
  /** Equity returned at close less the deposit. */
  pnl: number;
}

const bps = (n: number) => n / 10_000;

/** One position, opened, held and closed under `route`. */
export function simulateFees(s: FeeScenario, route: FeeRoute): FeeOutcome {
  const { equityUsd: e, leverage: l, holdDays, borrowApr } = s;
  const f = bps(route.openFeeBps);
  // The fee is a share of what's bought. Taken first, that's the notional left after the fee: F = f·L·(E − F).
  const openFee = route.placement === "first" ? (f * l * e) / (1 + f * l) : f * l * e;
  const equity = e - openFee;
  const exposureUsd = route.placement === "first" ? l * equity : l * e;
  const debtUsd = exposureUsd - equity;

  const years = holdDays / 365;
  // Simple interest, as docs/fees.md's tables (and crossoverDays' closed form) take it. Morpho's debt compounds, so
  // the real interest is larger by about borrowApr × years / 2 of itself: 0.5% over those tables' 60-day hold at 6%.
  // compare.ts's loopCost, which the app shows, compounds.
  const interest = debtUsd * borrowApr * years;
  const interestCut = interest * bps(route.interestCutBps);
  const atClose = exposureUsd * (1 + (s.assetMove ?? 0));
  const closeFee = atClose * bps(route.closeFeeBps);
  const swaps = (exposureUsd + atClose) * bps(s.swapCostBps);
  const ltv = exposureUsd > 0 ? debtUsd / exposureUsd : 0;
  const cost = interest + interestCut + openFee + closeFee + swaps;
  return {
    exposureUsd,
    debtUsd,
    equityUsd: equity,
    leverage: equity > 0 ? exposureUsd / equity : 0,
    ltv,
    liquidationDrop: s.lltv ? Math.max(1 - ltv / s.lltv, 0) : null,
    interest,
    interestCut,
    openFee,
    closeFee,
    swaps,
    revenue: interestCut + openFee + closeFee,
    cost,
    pnl: atClose - exposureUsd - cost,
  };
}

export interface PerpBenchmark {
  fundingApr: number;
  takerFeeBps: number;
}

/** How much cheaper than the perp the loop is over the hold, fees included (0.27 = 27% cheaper). */
export function cheaperThanPerp(s: FeeScenario, route: FeeRoute, perp: PerpBenchmark): number {
  const loop = simulateFees({ ...s, assetMove: 0 }, route).cost;
  const p = perpCost({ equityUsd: s.equityUsd, leverage: s.leverage, holdDays: s.holdDays, ...perp }).total;
  return p > 0 ? 1 - loop / p : 0;
}

/**
 * The fee per side, in bps of notional, that earns what an interest cut of `cutBps` earns from the same position over
 * its hold. Longer holds pay more interest, so the matching fee grows with the hold.
 */
export function matchingFeeBps(s: FeeScenario, cutBps: number): number {
  const cut = simulateFees(s, { ...FEE_ROUTES.none, interestCutBps: cutBps }).interestCut;
  return (cut / (2 * s.leverage * s.equityUsd)) * 10_000;
}

/** The hold, in days, past which an interest cut of `cutBps` earns more than a fee of `feeBps` on each side. */
export const crossoverDays = (leverage: number, borrowApr: number, cutBps: number, feeBps: number) =>
  leverage <= 1 || borrowApr <= 0 || cutBps <= 0
    ? Infinity
    : ((2 * bps(feeBps) * leverage) / ((leverage - 1) * borrowApr * bps(cutBps))) * 365;

export interface BookScenario {
  /** Average debt outstanding across all positions, in USD. */
  avgDebtUsd: number;
  leverage: number;
  /** Average hold, in days. Positions turn over 365 ÷ hold times a year. */
  holdDays: number;
  borrowApr: number;
  /** Notional added and reduced between opening and closing, as a share of what's opened (0.5 = half again). */
  modifyShare?: number;
}

export interface BookRevenue {
  /** Notional opened plus added per year. */
  boughtUsd: number;
  /** Notional reduced plus closed per year. */
  soldUsd: number;
  interestCut: number;
  openFees: number;
  closeFees: number;
  total: number;
}

/** skate9's yearly revenue across a book of positions. Prices are held flat, so what's sold matches what's bought. */
export function bookRevenue(b: BookScenario, route: FeeRoute): BookRevenue {
  const notional = (b.avgDebtUsd * b.leverage) / (b.leverage - 1);
  const traded = notional * (365 / b.holdDays) * (1 + (b.modifyShare ?? 0) / 2);
  const interestCut = b.avgDebtUsd * b.borrowApr * bps(route.interestCutBps);
  const openFees = traded * bps(route.openFeeBps);
  const closeFees = traded * bps(route.closeFeeBps);
  return { boughtUsd: traded, soldUsd: traded, interestCut, openFees, closeFees, total: interestCut + openFees + closeFees };
}
