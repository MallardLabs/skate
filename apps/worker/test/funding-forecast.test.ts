import type { FundingResponse as SdkFundingResponse, VenueFunding as SdkVenueFunding } from '@skate/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARKETS } from '../src/assets';
import { clearMemoryCache } from '../src/cache';
import { getFunding } from '../src/funding';
import { checkForecastFile, FORECAST_FAIL_S, FORECAST_KEY, FORECAST_TTL_S, MAX_BYTES, readForecast } from '../src/funding/forecast';
import { HOUR_MS } from '../src/funding/math';
import type { FundingResponse, VenueFunding } from '../src/types';
import { fakeR2 } from './fake-r2';
import example from './fixtures/forecast-example.json';

// The web reads the worker's rows as the SDK's types: the two copies must stay interchangeable.
export const toSdk = (v: VenueFunding): SdkVenueFunding => v;
export const fromSdk = (v: SdkVenueFunding): VenueFunding => v;
export const responseToSdk = (r: FundingResponse): SdkFundingResponse => r;

/** The fixture's origin, 2026-10-29 00:00 UTC. */
const ORIGIN = Date.UTC(2026, 9, 29);
const ctx = () => ({ waitUntil: () => {} });
const file = (patch: Record<string, unknown> = {}) => JSON.stringify({ ...example, ...patch });
const row = (asset: string, venue: string, horizons: Record<string, unknown>) => ({ asset, venue, horizons });
const q = (mean: number, q10 = mean - 0.01, q50 = mean, q90 = mean + 0.02) => ({ mean, q10, q50, q90 });

beforeEach(() => {
  clearMemoryCache();
  vi.spyOn(Date, 'now').mockReturnValue(ORIGIN + 2 * HOUR_MS);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('checkForecastFile', () => {
  it('takes the fixture whole: every asset and venue the worker lists, five horizons each', () => {
    const f = checkForecastFile(example, Date.now());
    expect(f.status).toBe('ok');
    expect(f.dropped).toEqual([]);
    expect(f.asOf).toBe(ORIGIN);
    const listed = Object.entries(MARKETS).flatMap(([asset, venues]) => Object.keys(venues).map((v) => `${v}:${asset}`));
    expect(Object.keys(f.rows!).sort()).toEqual(listed.sort());
    expect(f.rows!['hyperliquid:NVDA']!.horizons[365]).toEqual({ expected: expect.any(Number), range: [expect.any(Number), expect.any(Number)] });
    expect(Object.keys(f.rows!['bitget:SP500']!.horizons)).toEqual(['7', '30', '90', '180', '365']);
  });

  it('leaves out bad rows and horizons, saying why, and keeps the rest', () => {
    const f = checkForecastFile(
      {
        ...example,
        rows: [
          row('NVDA', 'hyperliquid', { 7: q(0.06, 0.05, 0.06, 0.08), 365: q(0.08, 0.07, 0.08, 0.1), 14: q(0.07) }),
          row('NVDA', 'hyperliquid', { 365: q(0.09) }),
          row('DOGE', 'binance', { 30: q(0.1) }),
          row('__proto__', 'toString', { 30: q(0.1) }),
          row('SPY', 'hyperliquid', { 30: q(0.05) }),
          row('NVDA', 'lighter', { 30: q(7.9), 90: { mean: 0.08, q10: 0.09, q50: 0.08, q90: 0.1 }, 365: { mean: Number.NaN } }),
          row('NVDA', 'arcus', { 30: q(0.18), 365: { ...q(0.15), q50: '0.15' } }),
          'nonsense',
        ],
      },
      Date.now(),
    );
    expect(f.status).toBe('ok');
    expect(Object.keys(f.rows!)).toEqual(['hyperliquid:NVDA', 'arcus:NVDA']);
    expect(f.rows!['hyperliquid:NVDA']!.horizons).toEqual({ 7: { expected: 0.06, range: [0.05, 0.08] }, 365: { expected: 0.08, range: [0.07, 0.1] } });
    expect(Object.keys(f.rows!['arcus:NVDA']!.horizons)).toEqual(['30']);
    expect(f.dropped).toEqual([
      'hyperliquid:NVDA: unknown horizon "14"',
      'hyperliquid:NVDA: duplicate row',
      'row 2: unknown asset "DOGE"',
      'row 3: unknown asset "__proto__"',
      `row 4: "hyperliquid" doesn't list SPY`,
      'lighter:NVDA 30d: mean is not a yearly rate within ±3',
      'lighter:NVDA 90d: quantiles out of order',
      'lighter:NVDA 365d: mean is not a yearly rate within ±3',
      'lighter:NVDA: no usable horizon',
      'arcus:NVDA 365d: q50 is not a yearly rate within ±3',
      'row 7: not an object',
    ]);
  });

  it("marks a range rough when its band borrowed other assets' errors, and ignores the other extra keys", () => {
    const f = checkForecastFile(
      {
        ...example,
        rows: [
          row('NVDA', 'hyperliquid', {
            90: { ...q(0.055, 0.055, 0.09, 0.125), bandQuality: 'series', rawRange: [0.063, 0.125] },
            180: { ...q(0.055), bandQuality: 'pooled-crypto' },
            365: { ...q(0.055), bandQuality: 'pooled' },
          }),
          row('NVDA', 'lighter', { 30: { ...q(0.06, 0.05, 0.06, 0.08), bandQuality: '<script>' } }),
        ],
      },
      Date.now(),
    );
    const h = f.rows!['hyperliquid:NVDA']!.horizons;
    expect(h[90]).toEqual({ expected: 0.055, range: [0.055, 0.125], bandQuality: 'series' });
    expect(h[180]).toMatchObject({ rough: true, bandQuality: 'pooled-crypto' });
    expect(h[365]).toMatchObject({ rough: true, bandQuality: 'pooled' });
    // An unknown label isn't passed on.
    expect(f.rows!['lighter:NVDA']!.horizons[30]).toEqual({ expected: 0.06, range: [0.05, 0.08] });
    expect(f.dropped).toEqual([]);
  });

  it('refuses a file it cannot date or read', () => {
    const now = Date.now();
    const error = (patch: Record<string, unknown>) => checkForecastFile({ ...example, ...patch }, now).error;
    expect(checkForecastFile([], now).error).toBe('not a JSON object');
    expect(error({ version: 2 })).toBe('unsupported version 2');
    expect(error({ model: '' })).toBe('model must be a string of 1 to 64 characters');
    expect(error({ origin: '2026-02-30' })).toBe('origin must be a UTC date, YYYY-MM-DD');
    expect(error({ origin: '2026-10-29T00:00:00Z' })).toBe('origin must be a UTC date, YYYY-MM-DD');
    expect(error({ origin: '2026-11-05' })).toBe('origin 2026-11-05 is in the future');
    expect(error({ rows: {} })).toBe('rows must be an array');
    expect(error({ rows: [row('DOGE', 'binance', { 30: q(0.1) })] })).toBe('no usable rows');
  });
});

describe('readForecast', () => {
  it('says why there is no forecast: no bucket, turned off, no file, a bad file', async () => {
    expect(await readForecast({})).toEqual({ status: 'unbound' });
    expect(await readForecast({ FORECASTS: fakeR2({ [FORECAST_KEY]: file() }), FUNDING_FORECAST: 'off' })).toEqual({ status: 'off' });
    expect((await readForecast({ FORECASTS: fakeR2() })).status).toBe('missing');
    clearMemoryCache();
    expect(await readForecast({ FORECASTS: fakeR2({ [FORECAST_KEY]: '{"version":1,' }) })).toEqual({ status: 'invalid', error: 'not valid JSON' });
    clearMemoryCache();
    const huge = fakeR2({ [FORECAST_KEY]: 'x'.repeat(MAX_BYTES + 1) });
    expect((await readForecast({ FORECASTS: huge })).error).toBe(`the file is ${MAX_BYTES + 1} bytes, over ${MAX_BYTES}`);
  });

  it('drops a forecast more than 72 hours past its origin, unless FORECAST_MAX_AGE_H allows it', async () => {
    const r2 = fakeR2({ [FORECAST_KEY]: file() });
    vi.mocked(Date.now).mockReturnValue(ORIGIN + 73 * HOUR_MS);
    const stale = await readForecast({ FORECASTS: r2 });
    expect(stale).toMatchObject({ status: 'stale', asOf: ORIGIN, model: 'fixture', error: 'origin 2026-10-29 is over 72 hours old' });
    expect((await readForecast({ FORECASTS: r2, FORECAST_MAX_AGE_H: '100' })).status).toBe('ok');
  });

  it('reads R2 once per hour, and once per ten minutes while it fails', async () => {
    const r2 = fakeR2({ [FORECAST_KEY]: file() });
    await readForecast({ FORECASTS: r2 }, ctx());
    await readForecast({ FORECASTS: r2 }, ctx());
    expect(r2.gets).toHaveLength(1);

    clearMemoryCache();
    r2.fail = new Error('R2 internal error');
    expect(await readForecast({ FORECASTS: r2 }, ctx())).toEqual({ status: 'unavailable', error: 'R2 internal error' });
    expect((await readForecast({ FORECASTS: r2 }, ctx())).status).toBe('unavailable');
    expect(r2.gets).toHaveLength(2);
    r2.fail = undefined;
    vi.mocked(Date.now).mockReturnValue(ORIGIN + 2 * HOUR_MS + FORECAST_FAIL_S * 1000);
    expect((await readForecast({ FORECASTS: r2 }, ctx())).status).toBe('ok');
    expect(r2.gets).toHaveLength(3);
    expect(FORECAST_TTL_S).toBe(3600);
  });
});

describe('getFunding with forecasts', () => {
  // Every venue is down here: the rows carry errors and no rates, which is when a forecast matters most.
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 500 }));
  });

  it('merges each venue’s forecast into its row, by venue and asset', async () => {
    const res = await getFunding(['NVDA', 'SP500'], ctx(), { FORECASTS: fakeR2({ [FORECAST_KEY]: file() }) });
    expect(res.forecastAsOf).toBe(ORIGIN);
    const nvda = res.assets.NVDA!;
    expect(nvda.map((r) => r.venue)).toEqual(['hyperliquid', 'lighter', 'arcus', 'binance', 'bitget']);
    expect(nvda.every((r) => r.forecast?.asOf === ORIGIN && r.forecast.model === 'fixture')).toBe(true);
    const src = example.rows.find((r) => r.asset === 'NVDA' && r.venue === 'arcus')!.horizons['365'];
    expect(nvda.find((r) => r.venue === 'arcus')!.forecast!.horizons[365]).toEqual({ expected: src.mean, range: [src.q10, src.q90] });
    expect(res.assets.SP500!.map((r) => r.venue)).toEqual(['hyperliquid', 'lighter', 'bitget']);
  });

  it('leaves a row without a forecast when its venue has none, and every row without one when the file is unusable', async () => {
    const partial = file({ rows: example.rows.filter((r) => !(r.asset === 'NVDA' && r.venue === 'bitget')) });
    const res = await getFunding(['NVDA'], ctx(), { FORECASTS: fakeR2({ [FORECAST_KEY]: partial }) });
    expect(res.assets.NVDA!.filter((r) => !r.forecast).map((r) => r.venue)).toEqual(['bitget']);

    clearMemoryCache();
    vi.mocked(Date.now).mockReturnValue(ORIGIN + 80 * HOUR_MS);
    const stale = await getFunding(['NVDA'], ctx(), { FORECASTS: fakeR2({ [FORECAST_KEY]: file() }) });
    expect(stale.forecastAsOf).toBeUndefined();
    expect(stale.assets.NVDA!.some((r) => 'forecast' in r)).toBe(false);

    const down = fakeR2();
    down.fail = new Error('R2 internal error');
    const noBucket = await getFunding(['NVDA'], ctx(), { FORECASTS: down });
    expect(noBucket.assets.NVDA).toHaveLength(5);
    expect(noBucket.assets.NVDA!.some((r) => 'forecast' in r)).toBe(false);
  });

  it('serves the same rows as before without a bucket', async () => {
    const res = await getFunding(['NVDA'], ctx());
    expect(Object.keys(res)).toEqual(['updatedAt', 'assets']);
    expect(res.assets.NVDA!.some((r) => 'forecast' in r)).toBe(false);
  });
});

describe('the forecast routes', () => {
  const route = async (path: string, env: Record<string, unknown>) => {
    const { default: worker } = await import('../src/index');
    return worker.fetch!(new Request(`https://skate-worker.test${path}`) as never, env as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
  };

  it('GET /v1/funding/forecast shows the checked file, or why there is none', async () => {
    const ok = await route('/v1/funding/forecast', { FORECASTS: fakeR2({ [FORECAST_KEY]: file() }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('public, max-age=300');
    const body = (await ok.json()) as { status: string; note: string; rows: Record<string, unknown> };
    expect(body.status).toBe('ok');
    expect(body.note).toBe('Fixture: sample numbers, not a forecast');
    expect(Object.keys(body.rows)).toHaveLength(67);

    const none = await route('/v1/funding/forecast', {});
    expect(none.status).toBe(503);
    expect(await none.json()).toEqual({ status: 'unbound' });
  });

  it('GET /v1/funding carries the forecasts', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 500 }));
    const res = await route('/v1/funding?assets=MSTR', { FORECASTS: fakeR2({ [FORECAST_KEY]: file() }) });
    const body = (await res.json()) as FundingResponse;
    expect(body.forecastAsOf).toBe(ORIGIN);
    expect(body.assets.MSTR!.every((r) => r.forecast?.horizons[7])).toBe(true);
  });
});
