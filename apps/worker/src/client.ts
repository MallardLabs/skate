// Browser entry point. Some venues refuse Cloudflare Worker egress (Binance geo-blocks it with HTTP 403; Bitget's WAF
// returns `{"cloudflare":"block"}`), but both serve the same public endpoints to browsers with CORS `*`. The web app
// uses this to fetch a venue directly when the worker reports it blocked. No Workers-only APIs are touched: the cache
// falls back to in-memory when `caches.default` is absent.
import { MARKETS } from './assets';
import { ADAPTERS, venueFunding } from './funding';
import type { Venue, VenueFunding } from './types';

/** Robinhood's 24/5 stock session (Sun 20:00 → Fri 20:00 ET): open now, and when it next opens (null while open). */
export { isUsEquity24x5Open, nextUsEquityOpen } from './keeper/decide';

/** The message a wallet signs to link, unlink or re-level Telegram alerts (POST /v1/alerts/telegram/...). */
export { alertsMessage, LINK_SIGNATURE_MAX_S } from './alerts/message';
export type { AlertsAction, AlertsMessageFields, AlertsNonceResponse, AlertsSignedBody } from './alerts/message';

/** Venues whose public APIs block Cloudflare Workers but not browsers. */
export const BROWSER_FALLBACK_VENUES: readonly Venue[] = ['binance', 'bitget'];

export async function fetchVenueFundingDirect(venue: Venue, asset: string): Promise<VenueFunding | null> {
  const market = MARKETS[asset]?.[venue];
  if (!market) return null;
  return venueFunding(ADAPTERS[venue], asset, market);
}

export type {
  AlertsConfigResponse,
  AlertsLinkRequest,
  AlertsLinkResponse,
  AlertThreshold,
  AssetYield,
  FundingResponse,
  MarketRates,
  MarketRatesResponse,
  Venue,
  VenueFunding,
  YieldsResponse,
} from './types';
