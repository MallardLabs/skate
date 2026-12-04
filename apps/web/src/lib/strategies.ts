/*
 * Earn's strategies: one per yield market, each a loop of its token against USDG. The table, the rail and the card all
 * quote a strategy at its reference leverage (earnRefLeverage), from the same rates, so they never disagree.
 */
import { earnRefLeverage, liqDrop, netApy } from "./earn";

/** What a strategy's numbers are made from; null where the read hasn't landed. */
export interface StrategyInputs {
  /** The market's key (marketKey). */
  key: string;
  symbol: string;
  /** The market's LLTV as a decimal (0.915). */
  lltv: number;
  /** leverageLimits(lltv).recommendedMax: the slider's cap. */
  recommendedMax: number;
  /** Native yield, null while its feed loads. */
  native: number | null;
  borrowApy: number | null;
  priceUsd: number | null;
  /** USDG still borrowable, in dollars. */
  roomUsd: number | null;
  /** Takes new loops (isOpenForNew). */
  open: boolean;
  /** The wallet has a loop in it. */
  held: boolean;
}

export interface Strategy extends StrategyInputs {
  /** The reference leverage it's quoted at. */
  lev: number;
  /** Net APY at `lev`. */
  apy: number | null;
  /** How far the token's price can fall before liquidation at `lev`. */
  liqDrop: number | null;
}

export function toStrategy(i: StrategyInputs): Strategy {
  const lev = earnRefLeverage(i.recommendedMax);
  return {
    ...i,
    lev,
    apy: i.native !== null && i.borrowApy !== null ? netApy(i.native, i.borrowApy, lev) : null,
    liqDrop: liqDrop(lev, i.lltv),
  };
}

/** Strategies Earn lists: those taking new loops, and any the wallet still has a loop in. */
export const shownStrategies = <S extends Pick<StrategyInputs, "open" | "held">>(rows: readonly S[]): S[] => rows.filter((r) => r.open || r.held);

export type StrategySort = "apy" | "risk" | "room";

const SORT_VALUE: Record<StrategySort, (s: Strategy) => number | null> = {
  apy: (s) => s.apy,
  // Lowest risk: the largest drop before liquidation first.
  risk: (s) => s.liqDrop,
  room: (s) => s.roomUsd,
};

/** Best first; ones closed to new loops, then unknown values, last. Ties keep the given order. */
export function sortStrategies(rows: readonly Strategy[], by: StrategySort): Strategy[] {
  const v = SORT_VALUE[by];
  return rows
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      if (a.s.open !== b.s.open) return a.s.open ? -1 : 1;
      const x = v(a.s) ?? -Infinity;
      const y = v(b.s) ?? -Infinity;
      return x === y ? a.i - b.i : y - x;
    })
    .map(({ s }) => s);
}

/** The best net APY among strategies taking new loops, for "Earn up to X%"; null until one is known. */
export function bestStrategy(rows: readonly Strategy[]): Strategy | null {
  let best: Strategy | null = null;
  for (const s of rows) if (s.open && s.apy !== null && (best === null || s.apy > best.apy!)) best = s;
  return best;
}

/** The leverage a strategy would take for `lev`: the user's, within its own slider cap. */
export const clampLeverage = (lev: number, recommendedMax: number) => Math.min(lev, Math.floor(recommendedMax * 100) / 100);

/** Each open strategy's net APY at the user's leverage (clamped to its cap), best first: the panel's comparison. */
export function compareAt(rows: readonly Strategy[], lev: number): { key: string; symbol: string; lev: number; apy: number }[] {
  return rows
    .filter((s) => s.open && s.native !== null && s.borrowApy !== null)
    .map((s) => {
      const L = clampLeverage(lev, s.recommendedMax);
      return { key: s.key, symbol: s.symbol, lev: L, apy: netApy(s.native!, s.borrowApy!, L) };
    })
    .sort((a, b) => b.apy - a.apy);
}
