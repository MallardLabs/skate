# Perp funding-rate APIs

Verified with live calls on 2026-10-05. All five venues list BTC, NVDA and MSTR perps, allow unauthenticated reads, and return `Access-Control-Allow-Origin: *`. Sign convention everywhere: **positive = longs pay shorts** (a cost to a leveraged long).

Overlap with Robinhood Chain stock tokens: TSLA, GOOGL, COIN, HOOD are on all five. SPY is on Binance, Bitget, Lighter, Arcus (Hyperliquid only has `xyz:SP500`).

## Annualizing

| Venue | Rate unit | Current-rate APR | Average over a window |
|---|---|---|---|
| Hyperliquid | decimal per 1h | `funding × 8760` | mean(hourly rows) × 8760 |
| Lighter | `/funding-rates`: 8h-normalized decimal. `/fundings` history: **percent** per 1h | `rate × 3 × 365` | mean(±rate / 100) × 8760 |
| Arcus | decimal per 1h | `fundingRate × 8760` | mean × 8760 |
| Binance | decimal per settlement (usually 8h, can change) | `rate × 24/intervalHours × 365` | sum(rates in window) × 365 / days |
| Bitget | decimal per settlement (8h) | `rate × 24/interval × 365` | sum(rates) × 365 / days |

Use **time-weighted sums** (total funding paid over the window × 365 / days) for averages: weekend/off-hours behaviour differs per venue, so per-row means across venues with different intervals are not comparable.

## Hyperliquid

- `POST https://api.hyperliquid.xyz/info`, `Content-Type: application/json`. 1200 weight/min/IP (`metaAndAssetCtxs` = 20, `fundingHistory` = 20 + per-20-rows).
- Main dex: BTC as `"BTC"`. Equity perps live on HIP-3 builder dexes, named `"<dex>:<TICKER>"`. Use **`xyz`** (trade.xyz): `xyz:NVDA`, `xyz:MSTR`, `xyz:TSLA`, `xyz:GOOGL`, `xyz:COIN`, `xyz:HOOD`, `xyz:SP500`. List dexes with `{"type":"perpDexs"}`.
- Current: `{"type":"metaAndAssetCtxs","dex":"xyz"}` (omit `dex` for main) → `[meta, assetCtxs]`, zip `meta.universe[i].name` with `assetCtxs[i].funding`. Also `oraclePx`, `markPx`, `premium`.
- History: `{"type":"fundingHistory","coin":"xyz:NVDA","startTime":ms,"endTime":ms}` → `[{coin,fundingRate,premium,time}]`. **Max 500 rows per call**, page with `startTime = last.time + 1`.
- Baselines: main dex 0.01%/8h (≈10.95% APR). xyz applies a 0.5 multiplier (floor ≈5.5% APR).

## Lighter

- Base `https://mainnet.zklighter.elliot.ai`. 60 req/min for standard users.
- Market ids (`GET /api/v1/orderBooks`): BTC=1, NVDA=110, MSTR=122, TSLA=112, GOOGL=116, COIN=109, HOOD=108, SPY=128. (Id 42 `SPX` is likely the SPX6900 memecoin, not the S&P.)
- Current: `GET /api/v1/funding-rates` → all markets across `exchange` ∈ {binance, bybit, hyperliquid, lighter}: `{"market_id":110,"exchange":"lighter","symbol":"NVDA","rate":3.2e-05}`. `rate` is the **8h-equivalent decimal**.
- History: `GET /api/v1/fundings?market_id=110&resolution=1h&start_timestamp=<sec>&end_timestamp=<sec>&count_back=1000` → `{"timestamp":sec,"value":"0.00094044","rate":"0.0004","direction":"long"}`. `rate` is **percent per hour**; `direction` `long` = longs pay (inferred, undocumented) so negate when `short`.
- RWA base interest 0.0032%/8h (≈3.5% APR floor); BTC 0.01%/8h.

## Arcus (on Robinhood Chain, ex-dYdX team)

- Docs https://docs.arcus.xyz (OpenAPI at `/api-reference/openapi.yml`). Base `https://api.arcus.xyz`. Trading is invite-only; **public market data needs no auth**. 1500 weight/min/IP.
- Markets: `GET /v1/markets` → BTC-USD (1), NVDA-USD (28), MSTR-USD (47), TSLA-USD (29), GOOGL-USD (14), COIN-USD (43), HOOD-USD (18), SPY-USD (23), QQQ-USD (24). Each object has `fundingRate`, `nextFundingRate`, `nextFundingAt`, `isOutsideRth`, `category`, `regularTradingHours`.
- History: `GET /v1/fundingRates?market=NVDA-USD&from=<µs>&to=<µs>&limit=1000`. **Timestamps are microseconds.** Newest first, max 1000 rows.
- RWA base = SOFR + 0.5%/yr (360-day basis), locked to base outside regular trading hours (20:00–04:00 ET, weekends, holidays). Dividends pass through funding.

## Binance USDⓈ-M

- Base `https://fapi.binance.com`. Stock perps: `contractType: "TRADIFI_PERPETUAL"`. Symbols `NVDAUSDT`, `MSTRUSDT`, `TSLAUSDT`, `GOOGLUSDT`, `COINUSDT`, `HOODUSDT`, `SPYUSDT`, `BTCUSDT`.
- Current: `GET /fapi/v1/premiumIndex?symbol=NVDAUSDT` → `lastFundingRate` (live estimate for next settlement), `interestRate` (0 for TradFi perps), `nextFundingTime`, `markPrice`.
- Interval: `GET /fapi/v1/fundingInfo` → `fundingIntervalHours` (default 8 if a symbol is absent).
- History: `GET /fapi/v1/fundingRate?symbol=NVDAUSDT&startTime=ms&endTime=ms&limit=1000` → `{fundingTime, fundingRate, markPrice, rateType}`. `rateType: "Special"` rows are one-off corporate-action settlements: on stock perps, the dividend paid to longs (below).

## Bitget

- Base `https://api.bitget.com`. Symbols `NVDAUSDT`, `MSTRUSDT`, … with `isRwa: "YES"`, `fundInterval: "8"`.
- Current: `GET /api/v2/mix/market/current-fund-rate?symbol=NVDAUSDT&productType=USDT-FUTURES` → `fundingRate`, `fundingRateInterval`, `nextUpdate`.
- History: `GET /api/v2/mix/market/history-fund-rate?symbol=NVDAUSDT&productType=usdt-futures&pageSize=100&pageNo=1` → newest first, **max 100 rows per page**, ~90 days available.

## 30-day average funding measured on 2026-10-05 (APR)

| | Hyperliquid | Lighter | Arcus | Binance | Bitget |
|---|---|---|---|---|---|
| BTC | 8.8% | 8.3% | 12.1% | 5.2% | 6.8% |
| NVDA | 5.2% (xyz) | 8.5% | 18.4% | 8.7% | 8.0% |
| MSTR | 12.5% (xyz) | 8.4% | 12.3% | 9.5% | 12.7% |

## Worker implementation notes

Found while building `apps/worker` (live calls on 2026-10-05). Code: `apps/worker/src/venues/*.ts`.

- **Lighter `/fundings` ignores `count_back` when `start_timestamp` is set.** It returns the whole range in ascending order (30 days = about 720 hourly rows in one call). The worker pages forward only if a response stops more than 2h short of the end.
- **Lighter history precision.** `rate` is rounded to 4 decimals of a percent (0.0001%/h, about 0.88% APR per step). `value` is the USD paid per 1 unit of base (≈ mark × rate / 100). Averages over hundreds of rows smooth the rounding out, but a single row is coarse.
- **Lighter `/funding-rates` also lists other exchanges' rates** (binance, bybit, hyperliquid) under Lighter's own market ids. Filter on `exchange === "lighter"`. Mark price comes from `GET /api/v1/orderBookDetails?market_id=N` (`mark_price`). That response also has `base_interest_rate: "0.0032"` (percent per 8h).
- **Arcus uses three time units.** `nextFundingAt` on `/v1/markets` is in **seconds**, history `time` is in **microseconds**, and the worker emits milliseconds. `fundingRate` is the rate just applied and `nextFundingRate` is the live estimate for the next settlement. `currentApr` uses `nextFundingRate`, which matches Binance's `lastFundingRate` and Hyperliquid's `funding` (both are predictions). `/v1/fundingRates` is newest-first and includes a `total` count. When `isOutsideRth` is true, every equity market sits at the same base rate (about 4.16% APR on the observation date).
- **Binance `Special` rows are real and large: they are the dividend.** Examples: NVDAUSDT −0.1117% on 2026-09-10 and SPYUSDT −0.2523% on 2026-09-18. All 12 through October 2026 landed at 00:00 UTC on an ex-date and paid longs 0.995× the dividend (fundstral's event study, 2026-10-29). The worker counts them since then, as cash the long received. Leaving them out, as it did before, overstated a Binance long's cost by about the dividend yield (0.4 to 1.1% a year on AAPL, MSFT and SPY). The 30-day NVDA figure in the table above (8.7%) includes the row; without it, it was about 10.1%: 0.1117% × 365/30 ≈ 1.36 points. A Special lands a second after the regular settlement, so the interval is inferred from regular rows only. `fundingTime` is stamped 1–2 ms after the hour, so infer intervals by rounding.
- **Bitget stock perps report `fundingRate: "0"` off-hours.** All of NVDA, MSTR, TSLA, GOOGL, COIN, HOOD and SPY did so at 02:30 ET on a Monday, and many history rows are 0. Errors come back as HTTP 400 with `{code:"40034", msg, data:null}`. `productType=USDT-FUTURES` (upper case) also works for `history-fund-rate`.
- **Hyperliquid**: `https://app.hyperliquid.xyz/trade/xyz:NVDA` is a valid deep link for HIP-3 markets. The xyz NVDA 30-day average from a correctly paginated pull (720 rows over 2 pages) was 5.7%, against 5.2% in the table above.
- **Trading-page links used**: `app.hyperliquid.xyz/trade/<coin>`, `app.lighter.xyz/trade/<SYM>`, `app.arcus.xyz/trade/<SYM>-USD`, `binance.com/en/futures/<SYM>USDT`, `bitget.com/futures/usdt/<SYM>USDT`. All returned 200 (Binance returned 202).
- **Error formats**: Binance returns HTTP 400 `{code:-1121,msg:"Invalid symbol."}`. Arcus returns HTTP 400 `{error:"invalid or missing market"}`.
- **Robinhood Chain Chainlink feeds are deviation-triggered (0.5%) with a 24h heartbeat.** NVDA had no round from 17:07 to 20:00 UTC on Friday 2026-10-02, while the market was open. USDG updates once a day (~15:40 UTC). The NVDA feed's first round of the week landed exactly at Sunday 20:00 ET (00:00 UTC Monday). So mainnet `updatedAt` age cannot tell whether a market is open.
- **Keeper semantics: the testnet feed ages as mainnet's does.** The keeper (`apps/worker/src/keeper/decide.ts`) copies each mainnet round newer than the testnet one with mainnet's own answer and publish time, `setAnswer(mainnetAnswer, min(mainnet updatedAt, testnet block time))`, whatever the market hours. Nothing is re-stamped, so the account factory's price guard ages a testnet feed exactly as mainnet's (a feed that stops publishing is refused on testnet when it would be on mainnet). Until 2026-10 the keeper re-stamped open markets with the testnet block time every 5 min, because the app read a feed older than 30 min as "market closed". That kept a dead mainnet round passing the testnet guard up to a day longer (audit 2026-10-24, lead 13).
  - **Market hours** come from the calendar, not feed age: Robinhood's 24/5 session (Sunday 20:00 to Friday 20:00 ET) and the account factory's holiday closures. The app's "Market closed, opens in" notice follows them. The SDK's `priceStale` means a feed past its 24h heartbeat and 2h grace (26h on Robinhood Chain), which a healthy feed never is.
  - **Cost:** one write per mainnet round, about 70 a day across the five feeds on a weekday (their October 2026 rounds) × ~38k gas (measured) × 0.01 gwei ≈ 0.00003 testnet ETH/day, plus Orbit's small L1 data component.
  - **syrupUSDG** is not a price: the keeper copies Chainlink's mainnet syrupUSDG / USDG exchange rate (18 decimals, published daily) like any other feed. If mainnet can't be read, it grows the testnet answer at `SYRUP_APY` once a heartbeat (a day) instead, so the feed keeps accruing rather than going stale.
  - `/v1/keeper/status` reports `marketOpen` (the calendar), `testnetStale` (past 26h) and `testnetAgeSeconds` (both measured against the testnet block time, as the SDK does), and `mainnetAgeSeconds`.

## Funding forecasts

Comparisons over a hold use each venue's forecast average funding where one is fresh, and the trailing averages above otherwise (`fundingFor` in `packages/sdk/src/compare.ts`).

- **Source.** The forecast engine (fundstral) publishes `funding/v1/latest.json` to the worker's R2 bucket once a day, in the shape of `FundingForecastFile` (`packages/sdk/src/compare.ts`). Horizons are 7, 30, 90, 180 and 365 days. Each gives the mean and the 10th, 50th and 90th percentiles of the average APR over the horizon.
- **Same measure as the averages here.** Positive means longs pay. A rate is total funding paid over the period × 365 / days. Binance's dividends count: its trailing averages include the `Special` rows, and the forecast's Binance rows include the dividends projected over each horizon.
- **Worker.** `apps/worker/src/funding/forecast.ts` checks the file, then merges it into `/v1/funding` rows as `forecast`. It checks the version, the origin date, assets and venues `MARKETS` lists, the horizons, finite rates within ±300%, and q10 ≤ q50 ≤ q90. A bad row or horizon is left out alone. A forecast older than 72 hours (`FORECAST_MAX_AGE_H`) isn't used. `GET /v1/funding/forecast` shows the checked file, or says why there is none.
- **App.** A hold at a horizon uses that horizon's mean. A hold between two horizons h1 < d < h2 uses the forward rate their averages imply: rate(d) = (h1·r1 + (d − h1)·f) / d with f = (h2·r2 − h1·r1) / (h2 − h1). The range ends work the same way, kept around the rate. So a 31-day hold prices near the 30-day forecast, not the 90-day one. A hold shorter than every horizon takes its own next horizon up; only the year's forecast stands in for longer holds. The cost list shows "7.9% (5.1–11.4%)" for a forecast and "5.8% 30d avg" without one. Holds of 2 days or less keep the live rate.
  - The export widens a range to hold its mean (`rawRange` keeps the band as built).
  - The worker passes `bandQuality` on. One that is `pooled` or `pooled-crypto` borrowed other assets' errors, so the worker also marks it `rough`. The line under the list then says "Range is rough." (or "Rough for Hyperliquid, Lighter."), never "80%".
  - A forecast that puts a venue's cost at or below zero falls back to that venue's trailing average, so the comparison doesn't vanish.
- **The bucket isn't created yet.** The `r2_buckets` binding in `apps/worker/wrangler.jsonc` is commented out until the account owner creates `skate-forecasts`. Until then `/v1/funding` has no forecasts.
