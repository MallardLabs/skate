// A published forecast file through the worker's own read path (readForecast, as from R2). The forecast engine runs
// this on its export before publishing it (`FORECAST_FILE=<path> pnpm --filter @skate/worker check-forecast`), at the
// current time. Without FORECAST_FILE it checks test/fixtures/forecast-live.json, a real export, at its own origin.
// Any row or horizon the checks would drop fails.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { FORECAST_KEY, readForecast } from '../src/funding/forecast';
import { HOUR_MS } from '../src/funding/math';
import { fakeR2 } from './fake-r2';

const given = process.env.FORECAST_FILE;
const path = given || fileURLToPath(new URL('./fixtures/forecast-live.json', import.meta.url));

afterEach(() => vi.restoreAllMocks());

describe(`forecast file ${given ? path : 'fixtures/forecast-live.json'}`, () => {
  it("passes the worker's checks whole", async () => {
    clearMemoryCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const text = readFileSync(path, 'utf8');
    const file = JSON.parse(text) as { origin: string; rows: { horizons: Record<string, unknown> }[] };
    // The snapshot is checked on its own day; a file given to check is checked now.
    if (!given) vi.spyOn(Date, 'now').mockReturnValue(Date.parse(`${file.origin}T00:00:00Z`) + 2 * HOUR_MS);

    const f = await readForecast({ FORECASTS: fakeR2({ [FORECAST_KEY]: text }) });
    const rows = Object.values(f.rows ?? {});
    const summary = {
      status: f.status,
      error: f.error,
      rows: rows.length,
      expected: file.rows.length,
      horizons: rows.reduce((n, r) => n + Object.keys(r.horizons).length, 0),
      expectedHorizons: file.rows.reduce((n, r) => n + Object.keys(r.horizons).length, 0),
      dropped: f.dropped ?? [],
    };
    console.log(`FORECAST_CHECK ${JSON.stringify(summary)}`);
    expect(summary).toMatchObject({ status: 'ok', dropped: [], rows: summary.expected, horizons: summary.expectedHorizons });
    expect(summary.error).toBeUndefined();
  });
});
