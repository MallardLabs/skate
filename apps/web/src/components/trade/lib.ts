import { defaultFees, compareVenues, loopCarryOnEquity, perpCarryOnEquity, referenceLeverage, snapBorrowApr, snapSwapBps, type RateInputs } from "../../lib/compare";
import { usableVenues } from "../../lib/funding";
import { leverageLimits, type MarketSnapshot, type Venue, type VenueFunding } from "@skate/sdk";
import { useSyncExternalStore } from "react";

/** Slower-in, soft-landing curve shared by the trade page's motion. */
export const EASE = [0.22, 1, 0.36, 1] as const;

/** "3×", "3.5×", "2.35×": leverage without trailing zeros, for headlines and button labels. */
export const fmtLevShort = (n: number) => `${Number(n.toFixed(2))}×`;
/** 0.4712 → "47%". */
export const fmtPct0 = (n: number) => `${Math.round(n * 100)}%`;
/** 0.77 → "77%", 0.625 → "62.5%". */
export const fmtPctTrim = (n: number, digits = 1) => `${Number((n * 100).toFixed(digits))}%`;

/**
 * A market's savings at its reference leverage (3× where allowed), against the cheapest perp: the number the trade
 * form shows for that market and leverage, so the hero and market list never promise more than a trade delivers.
 */
export function marketSavings(snap: MarketSnapshot, rows: VenueFunding[] | undefined): { lev: number; save: number } | null {
  const lev = referenceLeverage(leverageLimits(snap.market.params.lltv).recommendedMax);
  const cmp = costCompare(snap, rows, lev);
  return cmp && { lev, save: cmp.save };
}

export interface VenueCost {
  venue: Venue;
  name: string;
  url: string;
  /** Funding rate used (yearly). */
  rate: number;
  /** Yearly cost as a share of equity at the chosen leverage: funding, plus taker fees on opening and closing. */
  pct: number;
}

export interface CostCompare {
  /** skate9's yearly cost as a share of equity: interest, plus the pool's and skate9's fees on opening and closing. */
  loopPct: number;
  perpMin: number;
  perpMax: number;
  /** 1 − loop / cheapest perp, held a year. Negative when perps are cheaper right now. */
  save: number;
  /** The same over a short hold, where the fees paid once weigh more. */
  short: { days: number; save: number };
  /** Cheapest first. */
  venues: VenueCost[];
}

/** The short hold the cost panel also prices. */
export const SHORT_HOLD_DAYS = 30;

/**
 * skate9 against every perp venue listing the asset, as yearly cost on equity at `lev`: interest or funding, plus the
 * fees paid on opening and closing (the pool's and skate9's, or the perp's taker fee), spread over a year's hold.
 */
export function costCompare(snap: RateInputs | undefined, rows: VenueFunding[] | undefined, lev: number): CostCompare | null {
  const usable = usableVenues(rows);
  if (!snap || !usable.length || lev <= 1) return null;
  const borrowApr = snapBorrowApr(snap);
  const fees = defaultFees();
  const { venues } = compareVenues(usable, {
    equityUsd: 1_000,
    leverage: lev,
    holdDays: 365,
    borrowApr,
    swapCostBps: snapSwapBps(snap),
    tradeFeeBps: snap.tradeFeeBps,
    fees,
  });
  // Fees paid once, on opening and closing, as a share of equity: on the whole position each way.
  const oneOff = (bps: number) => (2 * lev * bps) / 10_000;
  const list = venues
    .filter((v): v is typeof v & { rate: number } => v.rate !== null)
    .map((v) => {
      const taker = oneOff(fees[v.funding.venue] ?? 0);
      return { venue: v.funding.venue, name: v.name, url: v.funding.marketUrl, rate: v.rate, pct: perpCarryOnEquity(v.rate, lev) + taker, taker };
    })
    .sort((a, b) => a.pct - b.pct);
  const first = list[0];
  const last = list[list.length - 1];
  if (!first || !last || !(first.pct > 0)) return null;
  const loopFees = oneOff(snapSwapBps(snap) + snap.tradeFeeBps);
  const loopCarry = loopCarryOnEquity(borrowApr, lev);
  const loopPct = loopCarry + loopFees;
  // Over a short hold, interest and funding shrink with time but the fees paid once don't.
  const t = SHORT_HOLD_DAYS / 365;
  const loopShort = loopCarry * t + loopFees;
  const perpShort = Math.min(...list.map((v) => (v.pct - v.taker) * t + v.taker));
  return {
    loopPct,
    perpMin: first.pct,
    perpMax: last.pct,
    save: 1 - loopPct / first.pct,
    short: { days: SHORT_HOLD_DAYS, save: perpShort > 0 ? 1 - loopShort / perpShort : -1 },
    venues: list.map(({ taker: _, ...v }) => v),
  };
}

/** Tracks a media query (e.g. the desktop breakpoint) without a resize listener per component. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = matchMedia(query);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => matchMedia(query).matches,
    () => false,
  );
}
