import { defaultFees, compareVenues, loopCarryOnEquity, perpCarryOnEquity, referenceLeverage, snapBorrowApr, snapSwapBps, type RateInputs } from "../../lib/compare";
import { usableVenues } from "../../lib/funding";
import { fundingFor, leverageLimits, type FundingSource, type SkateMarket, type Venue, type VenueFunding } from "@skate/sdk";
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
export function marketSavings(
  market: SkateMarket,
  rates: RateInputs,
  rows: VenueFunding[] | undefined,
): { lev: number; save: number } | null {
  const lev = referenceLeverage(leverageLimits(market.params.lltv).recommendedMax);
  const cmp = costCompare(rates, rows, lev);
  return cmp && { lev, save: cmp.save };
}

export interface VenueCost {
  venue: Venue;
  name: string;
  url: string;
  /** Funding rate used (yearly): the expected average over the hold where the venue has a forecast. */
  rate: number;
  /** The forecast's 80% range, or null for a trailing average. */
  range: [low: number, high: number] | null;
  /** The range borrows other assets' errors: rough. */
  rough: boolean;
  source: FundingSource;
  /** Yearly cost as a share of equity at the chosen leverage: funding, plus taker fees on opening and closing. */
  pct: number;
  /** Funding over a year, as a share of equity. */
  carry: number;
  /** Taker fees on opening and closing, as a share of equity. */
  fees: number;
}

export interface CostCompare {
  /** skate9's yearly cost as a share of equity: interest, plus the pool's and skate9's fees on opening and closing. */
  loopPct: number;
  /** skate9's yearly interest, and its fees on opening and closing, as shares of equity. */
  loopCarry: number;
  loopFees: number;
  perpMin: number;
  perpMax: number;
  /** 1 − loop / cheapest perp, held a year. Negative when perps are cheaper right now. */
  save: number;
  /** Cheapest first. */
  venues: VenueCost[];
}

/** A venue's funding in the cost list: "7.9% (5.1–11.4%)" from a forecast, "5.8% 30d avg" from history. */
export function fmtVenueFunding(v: Pick<VenueCost, "rate" | "range" | "source">): string {
  // A true minus, as elsewhere in the app.
  const pct = (x: number) => fmtPctTrim(x).replace("-", "−");
  const rate = pct(v.rate);
  if (v.source !== "forecast") return v.source === "now" ? `${rate} now` : `${rate} ${v.source} avg`;
  if (!v.range) return rate;
  const [low, high] = v.range;
  // "−0.4–3.2%" would read as a range from minus 0.4 to minus 3.2.
  if (low < 0) return `${rate} (${pct(low)} to ${pct(high)})`;
  return `${rate} (${Number((low * 100).toFixed(1))}–${pct(high)})`;
}

/**
 * The line under the cost list, saying what the rates are for a hold labelled `hold` ("1y"): forecasts or trailing
 * averages, and which ranges are rough.
 */
export function fundingNote(venues: Pick<VenueCost, "name" | "source" | "rough">[], hold: string): string {
  const forecasts = venues.filter((v) => v.source === "forecast");
  const others = venues.filter((v) => v.source !== "forecast");
  const avg = others.every((v) => v.source === "7d")
    ? "7-day average"
    : others.every((v) => v.source === "30d")
      ? "30-day average"
      : "trailing average";
  if (!forecasts.length) return `${avg[0]!.toUpperCase()}${avg.slice(1)} funding.`;
  // A rough range is never called an 80% range: it borrows other assets' errors.
  const rough = forecasts.filter((v) => v.rough);
  const all = rough.length === forecasts.length;
  const parts = all ? [`Expected funding over ${hold}.`, "Range is rough."] : [`Expected funding over ${hold}, 80% range.`];
  if (rough.length && !all) parts.push(`Rough for ${rough.map((v) => v.name).join(", ")}.`);
  if (others.length) parts.push(`Others: ${avg}.`);
  return parts.join(" ");
}

/**
 * What holding `days` costs on `equityUsd` of deposit, fees included: skate9, and each venue (cheapest first). Interest
 * and funding grow with the hold; the fees paid on opening and closing don't.
 */
export function holdCost(cmp: CostCompare, days: number, equityUsd: number) {
  const t = days / 365;
  const loop = equityUsd * (cmp.loopCarry * t + cmp.loopFees);
  const venues = cmp.venues.map((v) => ({ ...v, usd: equityUsd * (v.carry * t + v.fees) })).sort((a, b) => a.usd - b.usd);
  const min = venues[0]?.usd ?? 0;
  const max = venues[venues.length - 1]?.usd ?? 0;
  return { loop, venues, min, max, save: min > 0 ? 1 - loop / min : -1 };
}

/**
 * skate9 against every perp venue listing the asset, as yearly cost on equity at `lev`: interest or funding, plus the
 * fees paid on opening and closing (the pool's and skate9's, or the perp's taker fee), spread over a year's hold.
 * Funding is each venue's rate for a hold of `holdDays` (a year by default): its forecast for that horizon, else its
 * trailing average.
 */
export function costCompare(
  snap: RateInputs | undefined,
  rows: VenueFunding[] | undefined,
  lev: number,
  holdDays = 365,
): CostCompare | null {
  const usable = usableVenues(rows);
  if (!snap || !usable.length || lev <= 1) return null;
  const borrowApr = snapBorrowApr(snap);
  const fees = defaultFees();
  const { venues } = compareVenues(usable, {
    equityUsd: 1_000,
    leverage: lev,
    holdDays,
    borrowApr,
    swapCostBps: snapSwapBps(snap),
    tradeFeeBps: snap.tradeFeeBps,
    fees,
  });
  // Fees paid once, on opening and closing, as a share of equity: on the whole position each way.
  const oneOff = (bps: number) => (2 * lev * bps) / 10_000;
  const list = venues
    .flatMap(({ funding, name, basis: forecastOrTrailing }): VenueCost[] => {
      if (!forecastOrTrailing) return [];
      const taker = oneOff(fees[funding.venue] ?? 0);
      // A forecast that puts a venue's cost at or below zero (dividends, or a model's floor near zero) would leave
      // nothing to compare against, so that venue quotes its trailing average instead.
      let basis = forecastOrTrailing;
      if (basis.source === "forecast" && perpCarryOnEquity(basis.rate, lev) + taker <= 0) {
        basis = fundingFor({ ...funding, forecast: undefined }, holdDays) ?? basis;
      }
      const carry = perpCarryOnEquity(basis.rate, lev);
      const { rate, range, rough, source } = basis;
      return [{ venue: funding.venue, name, url: funding.marketUrl, rate, range, rough, source, pct: carry + taker, carry, fees: taker }];
    })
    .sort((a, b) => a.pct - b.pct);
  const first = list[0];
  const last = list[list.length - 1];
  if (!first || !last || !(first.pct > 0)) return null;
  const loopFees = oneOff(snapSwapBps(snap) + snap.tradeFeeBps);
  // TODO: credit the dividends skate9's own stock tokens reinvest (Robinhood's uiMultiplier, Base's B20 multiplier), as
  // Binance's are credited in its funding. How much passes through is unclear (fundstral docs/skate-integration.md, 8).
  const loopCarry = loopCarryOnEquity(borrowApr, lev);
  const loopPct = loopCarry + loopFees;
  return { loopPct, loopCarry, loopFees, perpMin: first.pct, perpMax: last.pct, save: 1 - loopPct / first.pct, venues: list };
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
