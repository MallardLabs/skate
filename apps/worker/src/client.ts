// Browser entry point. Some venues refuse Cloudflare Worker egress (Binance geo-blocks it with HTTP 403; Bitget's WAF
// returns `{"cloudflare":"block"}`), but both serve the same public endpoints to browsers with CORS `*`. The web app
// uses this to fetch a venue directly when the worker reports it blocked. No Workers-only APIs are touched: the cache
// falls back to in-memory when `caches.default` is absent.
import { MARKETS } from './assets';
import { ADAPTERS, venueFunding } from './funding';
import type { Venue, VenueFunding } from './types';

/** Venues whose public APIs block Cloudflare Workers but not browsers. */
export const BROWSER_FALLBACK_VENUES: readonly Venue[] = ['binance', 'bitget'];

export async function fetchVenueFundingDirect(venue: Venue, asset: string): Promise<VenueFunding | null> {
  const market = MARKETS[asset]?.[venue];
  if (!market) return null;
  return venueFunding(ADAPTERS[venue], asset, market);
}

export type { FundingResponse, Venue, VenueFunding } from './types';
