/**
 * Cost of a leveraged long: a Morpho loop versus a perpetual future.
 *
 * Loop: you own `L × equity` of the asset and owe `(L − 1) × equity` in USDG, so interest is paid only on the
 * borrowed part. Perp: funding is paid on the full `L × equity` notional. Rates are decimals per year
 * (0.05 = 5%); positive funding means longs pay.
 */

export type Venue = "hyperliquid" | "lighter" | "arcus" | "binance" | "bitget";

/** Shape served by the Skate worker's GET /v1/funding (apps/worker/src/types.ts). */
export interface VenueFunding {
  venue: Venue;
  asset: string;
  symbol: string;
  marketUrl: string;
  currentApr: number | null;
  apr7d: number | null;
  apr30d: number | null;
  intervalHours: number;
  nextFundingTime: number | null;
  markPrice: number | null;
  notes?: string[];
  error?: string;
  /** Forecast average funding by holding period. Absent when none is published, it is stale or it failed checks. */
  forecast?: FundingForecast;
}

export interface FundingResponse {
  updatedAt: number;
  assets: Record<string, VenueFunding[]>;
  /** Unix ms: the origin of the forecasts merged into the rows, when there are any. */
  forecastAsOf?: number;
}

/** Holding periods a funding forecast covers, in days. */
export const FORECAST_HORIZONS = [7, 30, 90, 180, 365] as const;
export type ForecastHorizon = (typeof FORECAST_HORIZONS)[number];

export interface HorizonFunding {
  /**
   * Expected average funding over the horizon, per year: the mean, since a perp's funding bill is linear in it. The same
   * measure as `apr30d`: total funding paid over the period × 365 / days.
   */
  expected: number;
  /** The 80% range: the 10th and 90th percentiles. */
  range: [low: number, high: number];
  /** The range borrows the spread of other assets' errors (too little history of its own): show it as rough. */
  rough?: boolean;
  /** Which errors the range came from: "series", "class", "pooled" or "pooled-crypto" (the last two are rough). */
  bandQuality?: string;
}

export interface FundingForecast {
  /** Unix ms: the forecast's origin. It uses funding settled before this. */
  asOf: number;
  model: string;
  horizons: Partial<Record<ForecastHorizon, HorizonFunding>>;
}

/**
 * The file the forecast engine publishes (R2 `funding/v1/latest.json`). The worker checks it and merges it into
 * /v1/funding rows. Mirrored for the engine in fundstral's docs/forecast-schema.md; unknown keys are ignored.
 */
export interface FundingForecastFile {
  version: 1;
  /** Model id, at most 64 characters, e.g. "fundstral-ens-1". */
  model: string;
  /** UTC date, "YYYY-MM-DD": the forecast uses funding settled before 00:00 UTC that day. */
  origin: string;
  /** ISO 8601 time the file was written. */
  generatedAt: string;
  /** Free text, e.g. "Fixture: sample numbers, not a forecast". */
  note?: string;
  rows: ForecastFileRow[];
}

export interface ForecastFileRow {
  /** Skate asset key, as in /v1/funding (e.g. "NVDA", "SP500"). */
  asset: string;
  venue: Venue;
  /** Keyed by horizon in days: "7", "30", "90", "180", "365". A missing horizon falls back to the trailing average. */
  horizons: Partial<Record<`${ForecastHorizon}`, ForecastQuantiles>>;
}

/** Average funding APR over the horizon (decimals, positive = longs pay): its mean and three quantiles. */
export interface ForecastQuantiles {
  mean: number;
  q10: number;
  q50: number;
  q90: number;
  /** Which errors the band came from: "series", "class", or "pooled" / "pooled-crypto" (rough: other assets'). */
  bandQuality?: string;
  /** Binance rows: the dividends paid to longs over the horizon, per year, already taken off the four numbers. */
  dividends?: number;
  /** The band as the model built it, when q10 to q90 was widened to hold the mean. */
  rawRange?: [number, number];
}

export interface VenueInfo {
  name: string;
  /**
   * Assumed taker fee per side in bps, at the base (no-volume) tier. Editable in the UI; check each venue's fee page
   * before relying on it.
   */
  takerFeeBps: number;
  feeNote: string;
}

export const VENUES: Record<Venue, VenueInfo> = {
  hyperliquid: { name: "Hyperliquid", takerFeeBps: 4.5, feeNote: "Base tier; HIP-3 equity dexes may add deployer fees" },
  lighter: { name: "Lighter", takerFeeBps: 0, feeNote: "Standard accounts trade fee-free" },
  arcus: { name: "Arcus", takerFeeBps: 5, feeNote: "Assumed; invite-only, fee schedule not public" },
  binance: { name: "Binance", takerFeeBps: 5, feeNote: "USDⓈ-M regular tier" },
  bitget: { name: "Bitget", takerFeeBps: 6, feeNote: "USDT-M base tier" },
};

export interface CostBreakdown {
  /** Interest or funding over the holding period, in USD. */
  carry: number;
  /** Entry + exit trading costs, in USD. */
  trading: number;
  total: number;
  /** total as a fraction of equity, annualized over the holding period. */
  annualizedOnEquity: number;
}

const breakdown = (carry: number, trading: number, equity: number, days: number): CostBreakdown => ({
  carry,
  trading,
  total: carry + trading,
  annualizedOnEquity: equity > 0 && days > 0 ? ((carry + trading) / equity) * (365 / days) : 0,
});

export interface LoopCostInput {
  equityUsd: number;
  leverage: number;
  holdDays: number;
  borrowApr: number;
  /** Swap fee + expected slippage per side, in bps of the swapped amount. */
  swapCostBps: number;
}

/** Loop: interest on the borrowed (L−1)×equity; swaps of the borrowed amount on open and on close. */
export function loopCost(i: LoopCostInput): CostBreakdown {
  const borrowed = i.equityUsd * Math.max(i.leverage - 1, 0);
  const carry = borrowed * i.borrowApr * (i.holdDays / 365);
  const trading = 2 * borrowed * (i.swapCostBps / 10_000);
  return breakdown(carry, trading, i.equityUsd, i.holdDays);
}

export interface PerpCostInput {
  equityUsd: number;
  leverage: number;
  holdDays: number;
  fundingApr: number;
  takerFeeBps: number;
}

/** Perp: funding on the full L×equity notional; taker fees on the notional on open and on close. */
export function perpCost(i: PerpCostInput): CostBreakdown {
  const notional = i.equityUsd * i.leverage;
  const carry = notional * i.fundingApr * (i.holdDays / 365);
  const trading = 2 * notional * (i.takerFeeBps / 10_000);
  return breakdown(carry, trading, i.equityUsd, i.holdDays);
}

/**
 * Funding APR above which the loop's carry is cheaper: borrowApr × (L − 1) / L.
 * Example: 6.5% borrow at 3x breaks even against 4.33% funding.
 */
export const breakEvenFundingApr = (borrowApr: number, leverage: number) =>
  leverage <= 1 ? 0 : (borrowApr * (leverage - 1)) / leverage;

/** Holding period (days) after which the loop is cheaper overall, or null if it never is / always is. */
export function breakEvenDays(loop: Omit<LoopCostInput, "holdDays">, perp: Omit<PerpCostInput, "holdDays">) {
  const loopDaily = loop.equityUsd * Math.max(loop.leverage - 1, 0) * loop.borrowApr / 365;
  const perpDaily = perp.equityUsd * perp.leverage * perp.fundingApr / 365;
  const loopFixed = loopCost({ ...loop, holdDays: 0 }).trading;
  const perpFixed = perpCost({ ...perp, holdDays: 0 }).trading;
  const dailyEdge = perpDaily - loopDaily; // what the loop saves per day
  const fixedGap = loopFixed - perpFixed; // what the loop costs extra up front
  if (dailyEdge <= 0) return fixedGap <= 0 ? 0 : null;
  return Math.max(fixedGap / dailyEdge, 0);
}

/** The forecast horizon for a hold: the shortest one at or above it, and the longest for holds past a year. */
export function forecastHorizon(holdDays: number): ForecastHorizon {
  return FORECAST_HORIZONS.find((h) => h >= holdDays) ?? 365;
}

/** Where a hold's funding rate came from: a forecast, a trailing average, or the live rate. */
export type FundingSource = "forecast" | "7d" | "30d" | "now";

export interface FundingBasis {
  /** Funding per year. */
  rate: number;
  /** The forecast's 80% range; null for a trailing or live rate. */
  range: [low: number, high: number] | null;
  /** The range is rough (see HorizonFunding.rough). */
  rough: boolean;
  /** Which errors the range came from (HorizonFunding.bandQuality); null for a trailing or live rate. */
  bandQuality: string | null;
  source: FundingSource;
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Band sources from best to roughest: an interpolated hold reports the rougher of its two horizons. */
const BAND_RANK = ["series", "class", "pooled", "pooled-crypto"];
const rougher = (a: string | undefined, b: string | undefined) =>
  BAND_RANK.indexOf(a ?? "") >= BAND_RANK.indexOf(b ?? "") ? (a ?? b ?? null) : (b ?? null);

/**
 * Average funding over (0, d] from the averages over two horizons around it, h1 <= d <= h2: the first h1 days at r1,
 * then the forward rate the two imply, f = (h2·r2 − h1·r1) / (h2 − h1). Continuous at both horizons.
 */
const between = (d: number, h1: number, r1: number, h2: number, r2: number) =>
  h1 === h2 ? r1 : (h1 * r1 + (d - h1) * ((h2 * r2 - h1 * r1) / (h2 - h1))) / d;

/**
 * The forecast for a hold of `d` days. A forecast horizon prices its own hold. A hold between two horizons takes the
 * rate their averages imply (`between`), and so do the ends of its range, kept around the rate. A hold shorter than
 * every horizon takes its own next horizon up (forecastHorizon), if the forecast has it; only the year's forecast
 * stands in for longer holds. Null when no horizon fits.
 */
function forecastFor(fc: FundingForecast, d: number): FundingBasis | null {
  const hs = FORECAST_HORIZONS.filter((h) => finite(fc.horizons[h]?.expected));
  const below = [...hs].reverse().find((h) => h <= d);
  const above = hs.find((h) => h >= d);
  const lo = below ?? (above === forecastHorizon(d) ? above : undefined);
  const hi = above ?? (below === 365 ? 365 : undefined);
  if (lo === undefined || hi === undefined) return null;
  const a = fc.horizons[lo]!;
  const b = fc.horizons[hi]!;
  const span = (x: HorizonFunding): [number, number] | null => {
    const [low, high] = Array.isArray(x.range) ? x.range : [];
    return finite(low) && finite(high) && low <= high ? [low, high] : null;
  };
  const ra = span(a);
  const rb = span(b);
  // lo < d < hi, or one horizon prices the hold itself.
  const at = (x: number, y: number) => (lo === hi ? x : between(d, lo, x, hi, y));
  const rate = at(a.expected, b.expected);
  const range: [number, number] | null =
    ra && rb ? [Math.min(at(ra[0], rb[0]), rate), Math.max(at(ra[1], rb[1]), rate)] : null;
  const quality = rougher(a.bandQuality, b.bandQuality);
  const rough = !!range && (a.rough === true || b.rough === true);
  return { rate, range, rough, bandQuality: range ? quality : null, source: "forecast" };
}

/**
 * The rate to compare against for a holding period. Short holds (2 days or less) use the live rate. Longer ones use the
 * venue's forecast (forecastFor), else a trailing average: 7 days for holds up to two weeks, 30 days beyond. A venue
 * without history has no rate for a longer hold: one hour's funding swings too much to stand in for a month's.
 */
export function fundingFor(f: VenueFunding, holdDays: number): FundingBasis | null {
  const trailing = (source: FundingSource, rate: number | null): FundingBasis | null =>
    rate === null ? null : { rate, range: null, rough: false, bandQuality: null, source };
  if (holdDays <= 2) return trailing("now", f.currentApr) ?? trailing("7d", f.apr7d) ?? trailing("30d", f.apr30d);
  const fc = f.forecast && forecastFor(f.forecast, holdDays);
  if (fc) return fc;
  if (holdDays <= 14) return trailing("7d", f.apr7d) ?? trailing("30d", f.apr30d);
  return trailing("30d", f.apr30d) ?? trailing("7d", f.apr7d);
}

/** The rate alone (see fundingFor). */
export function representativeFunding(f: VenueFunding, holdDays: number): number | null {
  return fundingFor(f, holdDays)?.rate ?? null;
}
