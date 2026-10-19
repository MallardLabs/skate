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
  /** Yearly funding as a share of equity at the chosen leverage. */
  pct: number;
}

export interface CostCompare {
  /** skate9's yearly interest as a share of equity. */
  loopPct: number;
  perpMin: number;
  perpMax: number;
  /** 1 − loop / cheapest perp. Negative when perps are cheaper right now. */
  save: number;
  /** Cheapest first. */
  venues: VenueCost[];
}

/** skate9 against every perp venue listing the asset, as yearly carry on equity at `lev`. */
export function costCompare(snap: RateInputs | undefined, rows: VenueFunding[] | undefined, lev: number): CostCompare | null {
  const usable = usableVenues(rows);
  if (!snap || !usable.length || lev <= 1) return null;
  const borrowApr = snapBorrowApr(snap);
  const { venues } = compareVenues(usable, {
    equityUsd: 1_000,
    leverage: lev,
    holdDays: 365,
    borrowApr,
    swapCostBps: snapSwapBps(snap),
    fees: defaultFees(),
  });
  const list = venues
    .filter((v): v is typeof v & { rate: number } => v.rate !== null)
    .map((v) => ({ venue: v.funding.venue, name: v.name, url: v.funding.marketUrl, rate: v.rate, pct: perpCarryOnEquity(v.rate, lev) }))
    .sort((a, b) => a.pct - b.pct);
  const first = list[0];
  const last = list[list.length - 1];
  if (!first || !last || !(first.pct > 0)) return null;
  const loopPct = loopCarryOnEquity(borrowApr, lev);
  return { loopPct, perpMin: first.pct, perpMax: last.pct, save: 1 - loopPct / first.pct, venues: list };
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
