// Funding forecasts. The forecast engine (fundstral) publishes one JSON file a day to R2, `funding/v1/latest.json`, in
// the shape of FundingForecastFile (@skate/sdk). The worker checks it, keeps the rows and horizons that pass, and merges
// them into /v1/funding by venue and asset. Whatever goes wrong (no bucket, no file, a bad file, an old one, R2 down)
// leaves the rows without a forecast, so the app quotes the trailing averages: nothing here can fail a funding request.
import { MARKETS } from '../assets';
import { cached, type WaitUntil } from '../cache';
import { errorMessage } from '../http';
import { FORECAST_HORIZONS, type ForecastStatusResponse, type FundingForecast } from '../types';
import { DAY_MS, HOUR_MS } from './math';

export const FORECAST_KEY = 'funding/v1/latest.json';
/** The file changes once a day; an hour keeps R2 reads to a few per isolate a day. */
export const FORECAST_TTL_S = 3600;
export const FORECAST_STALE_S = 6 * 3600;
/** When R2 can't be read, answer from that failure this long before reading again. */
export const FORECAST_FAIL_S = 600;
/** Hours past its origin a forecast still counts (FORECAST_MAX_AGE_H overrides). */
export const DEFAULT_MAX_AGE_H = 72;
/** A real file is about 70 rows of five horizons, some 20 kB. */
export const MAX_BYTES = 1_000_000;
const MAX_ROWS = 2_000;
/** A yearly funding rate past ±300% is a unit or sign mistake, not a forecast. */
export const MAX_ABS_APR = 3;

/** The part of an R2 bucket the reader uses. */
export interface ForecastBucket {
  get(key: string): Promise<{ size: number; text(): Promise<string> } | null>;
}

export interface ForecastEnv {
  FORECASTS?: ForecastBucket;
  FUNDING_FORECAST?: string;
  FORECAST_MAX_AGE_H?: string;
}

type Checked = ForecastStatusResponse & { status: 'ok' | 'invalid' | 'missing' };

const invalid = (error: string): Checked => ({ status: 'invalid', error });
/** "2026-10-29" for a unix ms time. */
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isRate = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= MAX_ABS_APR;
const QUANTILES = ['mean', 'q10', 'q50', 'q90'] as const;
/** The band sources the engine names; "pooled" and "pooled-crypto" borrow other assets' errors, so they're rough. */
const BAND_QUALITY = new Set(['series', 'class', 'pooled', 'pooled-crypto']);
const ROUGH = new Set(['pooled', 'pooled-crypto']);

/** Why a horizon's numbers can't be used, or null when they can. */
function quantileProblem(q: unknown): string | null {
  if (!isObject(q)) return 'not an object';
  for (const k of QUANTILES) if (!isRate(q[k])) return `${k} is not a yearly rate within ±${MAX_ABS_APR}`;
  const { q10, q50, q90 } = q as Record<(typeof QUANTILES)[number], number>;
  return q10 <= q50 && q50 <= q90 ? null : 'quantiles out of order';
}

/**
 * Check a published file. The file as a whole must name version 1, a model and a UTC origin date that isn't in the
 * future. A row must name an asset and a venue that /v1/funding lists; a horizon must be one of FORECAST_HORIZONS with
 * finite rates and q10 ≤ q50 ≤ q90. A bad row or horizon is left out (and listed in `dropped`), not the whole file.
 */
export function checkForecastFile(raw: unknown, nowMs: number): Checked {
  if (!isObject(raw)) return invalid('not a JSON object');
  if (raw.version !== 1) return invalid(`unsupported version ${String(raw.version)}`);
  const { model, origin, note } = raw;
  if (typeof model !== 'string' || !model.trim() || model.length > 64) return invalid('model must be a string of 1 to 64 characters');
  const asOf = typeof origin === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(origin) ? Date.parse(`${origin}T00:00:00Z`) : NaN;
  // The round trip refuses dates that don't exist, such as 2026-02-30.
  if (!Number.isFinite(asOf) || day(asOf) !== origin) return invalid('origin must be a UTC date, YYYY-MM-DD');
  if (asOf > nowMs + DAY_MS) return invalid(`origin ${origin} is in the future`);
  if (!Array.isArray(raw.rows)) return invalid('rows must be an array');
  if (raw.rows.length > MAX_ROWS) return invalid(`more than ${MAX_ROWS} rows`);

  const rows: Record<string, FundingForecast> = {};
  const dropped: string[] = [];
  raw.rows.forEach((row: unknown, i) => {
    if (!isObject(row)) return void dropped.push(`row ${i}: not an object`);
    const { asset, venue } = row;
    const markets = typeof asset === 'string' && Object.hasOwn(MARKETS, asset) ? MARKETS[asset] : undefined;
    if (!markets) return void dropped.push(`row ${i}: unknown asset ${JSON.stringify(asset)}`);
    if (typeof venue !== 'string' || !Object.hasOwn(markets, venue)) {
      return void dropped.push(`row ${i}: ${JSON.stringify(venue)} doesn't list ${asset}`);
    }
    const key = `${venue}:${asset}`;
    if (rows[key]) return void dropped.push(`${key}: duplicate row`);
    if (!isObject(row.horizons)) return void dropped.push(`${key}: no horizons`);
    const horizons: FundingForecast['horizons'] = {};
    for (const [h, q] of Object.entries(row.horizons)) {
      const horizon = FORECAST_HORIZONS.find((x) => String(x) === h);
      if (!horizon) {
        dropped.push(`${key}: unknown horizon ${JSON.stringify(h)}`);
        continue;
      }
      const problem = quantileProblem(q);
      if (problem) {
        dropped.push(`${key} ${h}d: ${problem}`);
        continue;
      }
      const { mean, q10, q90 } = q as Record<(typeof QUANTILES)[number], number>;
      const quality = (q as { bandQuality?: unknown }).bandQuality;
      const bandQuality = typeof quality === 'string' && BAND_QUALITY.has(quality) ? quality : undefined;
      horizons[horizon] = {
        expected: mean,
        range: [q10, q90],
        ...(bandQuality ? { bandQuality } : {}),
        ...(bandQuality && ROUGH.has(bandQuality) ? { rough: true } : {}),
      };
    }
    if (!Object.keys(horizons).length) return void dropped.push(`${key}: no usable horizon`);
    rows[key] = { asOf, model, horizons };
  });
  if (!Object.keys(rows).length) return { ...invalid('no usable rows'), dropped };
  return { status: 'ok', asOf, model, ...(typeof note === 'string' && note ? { note: note.slice(0, 200) } : {}), rows, dropped };
}

async function loadForecast(bucket: ForecastBucket): Promise<Checked> {
  const obj = await bucket.get(FORECAST_KEY);
  if (!obj) return { status: 'missing', error: `no ${FORECAST_KEY} in the bucket` };
  if (obj.size > MAX_BYTES) return invalid(`the file is ${obj.size} bytes, over ${MAX_BYTES}`);
  let raw: unknown;
  try {
    raw = JSON.parse(await obj.text());
  } catch {
    return invalid('not valid JSON');
  }
  const checked = checkForecastFile(raw, Date.now());
  if (checked.status !== 'ok') console.warn('[forecast] not used:', checked.error);
  else if (checked.dropped?.length) console.warn(`[forecast] left out ${checked.dropped.length}:`, checked.dropped.slice(0, 5).join('; '));
  return checked;
}

const maxAgeHours = (env: ForecastEnv) => {
  const h = Number(env.FORECAST_MAX_AGE_H);
  return env.FORECAST_MAX_AGE_H?.trim() && Number.isFinite(h) && h > 0 ? h : DEFAULT_MAX_AGE_H;
};

/** The published forecast as checked, or why there is none. Never throws. */
export async function readForecast(env: ForecastEnv, ctx?: WaitUntil): Promise<ForecastStatusResponse> {
  const bucket = env.FORECASTS;
  if (!bucket) return { status: 'unbound' };
  if (env.FUNDING_FORECAST?.trim().toLowerCase() === 'off') return { status: 'off' };
  let f: Checked;
  try {
    f = await cached('forecast:v1', FORECAST_TTL_S, () => loadForecast(bucket), {
      edge: true,
      ctx,
      staleSeconds: FORECAST_STALE_S,
      failSeconds: FORECAST_FAIL_S,
    });
  } catch (err) {
    return { status: 'unavailable', error: errorMessage(err) };
  }
  if (f.status !== 'ok' || f.asOf === undefined) return f;
  const hours = maxAgeHours(env);
  if (Date.now() - f.asOf > hours * HOUR_MS) {
    return { status: 'stale', asOf: f.asOf, model: f.model, error: `origin ${day(f.asOf)} is over ${hours} hours old` };
  }
  return f;
}

/** A row's forecast from a checked file, by venue and asset. */
export function forecastFor(f: ForecastStatusResponse | null, venue: string, asset: string): FundingForecast | undefined {
  if (f?.status !== 'ok' || !f.rows) return undefined;
  const key = `${venue}:${asset}`;
  return Object.hasOwn(f.rows, key) ? f.rows[key] : undefined;
}
