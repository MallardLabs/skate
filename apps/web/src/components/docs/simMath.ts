import { leverageLimits, perpCost, VENUES, type SkateDeployment, type VenueFunding } from "@skate/sdk";
import { compareVenues, defaultFees, loopCostWithFee, referenceLeverage } from "../../lib/compare";
import { usableVenues } from "../../lib/funding";
import { isYieldMarket } from "../../lib/skate";

/** Holding periods the simulator offers. */
export const HOLDS = [
  { days: 7, label: "1 week" },
  { days: 30, label: "1 month" },
  { days: 90, label: "3 months" },
  { days: 365, label: "1 year" },
] as const;
export type HoldDays = (typeof HOLDS)[number]["days"];

/** Shown, and labelled "Example", when there's no chain or funding data. Same figures as the rest of the Docs. */
export const EXAMPLE = { borrowApr: 0.064, fundingApr: 0.081, swapBps: 30, tradeFeeBps: 10 };
const EXAMPLE_PRICE: Record<string, number> = { NVDA: 181.92, cbBTC: 112_000, MSTR: 340 };
export const examplePrice = (symbol: string) => EXAMPLE_PRICE[symbol] ?? 100;

/** Testnet LLTVs, used only when no deployment is bundled at all. */
const FALLBACK_MARKETS: { symbol: string; lltv: bigint }[] = [
  { symbol: "NVDA", lltv: 770000000000000000n },
  { symbol: "cbBTC", lltv: 860000000000000000n },
  { symbol: "MSTR", lltv: 625000000000000000n },
];

export interface SimMarket {
  symbol: string;
  /** LLTV as a fraction. */
  lltv: number;
  /** Highest leverage the ruler allows (the SDK's recommendedMax, as the ruler rounds it). */
  maxLev: number;
  /** Default leverage: 3× where the market allows it. */
  refLev: number;
}

/** The deployment's long markets (yield loops and the dev-only LAB market left out), or the testnet set when nothing is deployed. */
export function simMarkets(deployment: SkateDeployment | undefined): SimMarket[] {
  const raw = deployment
    ? deployment.markets.filter((m) => m.symbol !== "LAB" && !isYieldMarket(m.symbol)).map((m) => ({ symbol: m.symbol, lltv: m.params.lltv }))
    : FALLBACK_MARKETS;
  return raw.map(({ symbol, lltv }) => {
    const { recommendedMax } = leverageLimits(lltv);
    // LeverageRuler stops at its last tick: the cap rounded down to 0.1×.
    const maxLev = Math.min(recommendedMax, Math.max(Math.floor(recommendedMax * 10) / 10, 2));
    return { symbol, lltv: Number(lltv) / 1e18, maxLev, refLev: referenceLeverage(recommendedMax) };
  });
}

/**
 * Morpho Blue's liquidation incentive factor: min(1.15, 1 / (1 − 0.3 × (1 − LLTV))). A liquidator takes collateral
 * worth this multiple of the debt it repays.
 */
export const liquidationIncentive = (lltv: number) => Math.min(1.15, 1 / (1 - 0.3 * (1 - lltv)));

/** Example perp maintenance margin (venues use about 0.5–3% of the position). */
export const PERP_MM = 0.025;
/** Price drop that liquidates a perp: about 1/L − maintenance margin. */
export const perpLiqDrop = (L: number, mm = PERP_MM) => Math.max(0, 1 / L - mm);
/** Price drop that liquidates a skate9 long: 1 − (L − 1) / (L × LLTV). */
export const skateLiqDrop = (L: number, lltv: number) => Math.max(0, 1 - (L - 1) / (L * lltv));
/** The skate9 leverage whose liquidation drop is `drop`: L = 1 / (1 − LLTV × (1 − drop)), at least 1. */
export const levForDrop = (drop: number, lltv: number) => Math.max(1, 1 / (1 - lltv * (1 - drop)));

export interface SimInput {
  equity: number;
  leverage: number;
  /** Price move as a fraction (0.1 = +10%). */
  move: number;
  holdDays: number;
  lltv: number;
  price: number;
  borrowApr: number;
}

export interface SimResult {
  exposure: number;
  debt: number;
  /** Collateral bought and supplied, in tokens. */
  units: number;
  /** Price drop that liquidates: 1 − (L − 1) / (L × LLTV). */
  liqDrop: number;
  liqPrice: number;
  /** The same drop once the period's interest has been added to the debt. */
  liqDropEnd: number;
  health: number;
  /** Health after the move and the period's interest. */
  healthAt: number;
  /** Past liquidation at the end of the period: the move is a drop beyond liqDropEnd. */
  liquidated: boolean;
  interest: number;
  /** P&L at the move after interest, as a share of the deposit (losses stop at −100%). */
  pnlPct: number;
  pnlUsd: number;
  /** If liquidated: the loss when it happens right at the liquidation price, penalty and interest included. */
  liqLossPct: number;
}

/** A skate9 long at entry and after the chosen move and holding period. Everything is per unit of deposit, then scaled. */
export function simulate(i: SimInput): SimResult {
  const L = i.leverage;
  const D = Math.max(i.equity, 0);
  const b = L - 1; // debt per $ of deposit
  const t = i.holdDays / 365;
  const interestPct = b * i.borrowApr * t;
  const liqDrop = skateLiqDrop(L, i.lltv);
  const health = b > 0 ? (L * i.lltv) / b : Number.POSITIVE_INFINITY;
  // By the end of the period the debt has grown by the interest, so the line sits closer.
  const debtEnd = b + interestPct;
  const healthAt = b > 0 ? (L * i.lltv * (1 + i.move)) / debtEnd : Number.POSITIVE_INFINITY;
  // Morpho liquidates only once LTV is strictly above LLTV.
  const liquidated = b > 0 && healthAt < 1 - 1e-9;
  const pnlPct = Math.max(-1, Math.max(-1, L * i.move) - interestPct);
  // Liquidated right at the line: equity left is debt × (1 / LLTV − 1); the liquidator's incentive comes out of it.
  const left = Math.max(0, debtEnd * (1 / i.lltv - liquidationIncentive(i.lltv)));
  const liqLossPct = Math.min(1, 1 - left);
  return {
    exposure: D * L,
    debt: D * b,
    units: i.price > 0 ? (D * L) / i.price : 0,
    liqDrop,
    liqPrice: i.price * (1 - liqDrop),
    liqDropEnd: Math.max(0, 1 - debtEnd / (L * i.lltv)),
    health,
    healthAt,
    liquidated,
    interest: D * interestPct,
    pnlPct,
    pnlUsd: D * pnlPct,
    liqLossPct,
  };
}

export interface SimCosts {
  /** skate9 interest over the period. */
  loop: number;
  /** Perp funding over the period: cheapest and median venue (equal with example rates). */
  perpLow: number;
  perpMid: number;
  /** 1 − loop / cheapest perp. null when perps cost nothing or pay longs. */
  save: number | null;
  /** Some venue's rate is its forecast for the period, not a trailing average. */
  forecast: boolean;
  /** True when interest alone is cheaper, but the open and close fees (swap and skate9's) hand the period to the cheapest perp. */
  feesFlip: boolean;
  live: boolean;
}

/**
 * Carry for the holding period: interest on the borrowed (L − 1) × deposit against funding on the whole L × deposit.
 * Venue rates follow the period, as in the trade panel: each venue's forecast for it, else its 7-day average for a
 * week and its 30-day average beyond.
 */
export function holdingCosts(
  rows: VenueFunding[] | undefined,
  i: { equity: number; leverage: number; holdDays: number; borrowApr: number; swapBps: number; tradeFeeBps: number },
): SimCosts {
  const usable = usableVenues(rows);
  const base = {
    equityUsd: Math.max(i.equity, 0),
    leverage: i.leverage,
    holdDays: i.holdDays,
    borrowApr: i.borrowApr,
    swapCostBps: i.swapBps,
    tradeFeeBps: i.tradeFeeBps,
  };
  if (usable.length) {
    const { loop, venues, cheapest } = compareVenues(usable, { ...base, fees: defaultFees() });
    const carries = venues
      .flatMap((v) => (v.perp ? [v.perp.carry] : []))
      .sort((a, b) => a - b);
    if (carries.length && cheapest?.perp) {
      const low = carries[0]!;
      const mid = (carries[(carries.length - 1) >> 1]! + carries[carries.length >> 1]!) / 2;
      return {
        loop: loop.carry,
        perpLow: low,
        perpMid: mid,
        save: low > 0 ? 1 - loop.carry / low : null,
        feesFlip: loop.carry < low && loop.total > cheapest.perp.total,
        forecast: venues.some((v) => v.perp && v.basis?.source === "forecast"),
        live: true,
      };
    }
  }
  const loop = loopCostWithFee(base);
  // Example rates: compare against the lowest taker fee any venue charges, so the fee check stays conservative.
  const takerFeeBps = Math.min(...Object.values(VENUES).map((v) => v.takerFeeBps));
  const perp = perpCost({ equityUsd: base.equityUsd, leverage: i.leverage, holdDays: i.holdDays, fundingApr: EXAMPLE.fundingApr, takerFeeBps });
  return {
    loop: loop.carry,
    perpLow: perp.carry,
    perpMid: perp.carry,
    save: perp.carry > 0 ? 1 - loop.carry / perp.carry : null,
    feesFlip: loop.carry < perp.carry && loop.total > perp.total,
    forecast: false,
    live: false,
  };
}

/* ---------- Formatting ---------- */

const MINUS = "−";
const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "$1,000" for big round figures; cents below $1,000 (and always when asked). */
export const money = (n: number, cents?: boolean) => ((cents ?? Math.abs(n) < 1000) ? usd2 : usd0).format(n).replace("-", MINUS);
export const signedMoney = (n: number) => `${n >= 0 ? "+" : MINUS}${money(Math.abs(n))}`;
/** 0.296 → "+29.6%". */
export const signedPct = (n: number, digits = 1) => {
  const r = Number((Math.abs(n) * 100).toFixed(digits));
  return `${r === 0 ? "" : n > 0 ? "+" : MINUS}${r.toFixed(digits)}%`;
};
/** 0.134 → "13.4%"; 0.77 → "77%". */
export const pctTrim = (n: number, digits = 1) => `${Number((n * 100).toFixed(digits))}%`;
/** Token amounts: 2 decimals from 1 up, 4 below, none past 10,000. */
export const units = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: n >= 10_000 ? 0 : n >= 1 ? 2 : 4, minimumFractionDigits: n >= 10_000 ? 0 : n >= 1 ? 2 : 4 });
/** "3×", "2.35×". */
export const lev = (n: number) => `${Number(n.toFixed(2))}×`;
