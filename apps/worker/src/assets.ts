import type { Venue } from './types';
import type { VenueMarket } from './venues/types';

export const DEFAULT_ASSETS = ['BTC', 'NVDA', 'MSTR'] as const;

/**
 * Asset → venue-native market. A missing venue means it does not list the asset
 * (Hyperliquid has no SPY; only `xyz:SP500`, which is a different index).
 * Equity perps on Hyperliquid live on the trade.xyz HIP-3 dex (`xyz:` prefix).
 * Lighter market ids come from GET /api/v1/orderBooks.
 */
export const MARKETS: Record<string, Partial<Record<Venue, VenueMarket>>> = {
  BTC: {
    hyperliquid: { symbol: 'BTC' },
    lighter: { symbol: 'BTC', id: 1 },
    arcus: { symbol: 'BTC-USD' },
    binance: { symbol: 'BTCUSDT' },
    bitget: { symbol: 'BTCUSDT' },
  },
  NVDA: {
    hyperliquid: { symbol: 'xyz:NVDA' },
    lighter: { symbol: 'NVDA', id: 110 },
    arcus: { symbol: 'NVDA-USD' },
    binance: { symbol: 'NVDAUSDT' },
    bitget: { symbol: 'NVDAUSDT' },
  },
  MSTR: {
    hyperliquid: { symbol: 'xyz:MSTR' },
    lighter: { symbol: 'MSTR', id: 122 },
    arcus: { symbol: 'MSTR-USD' },
    binance: { symbol: 'MSTRUSDT' },
    bitget: { symbol: 'MSTRUSDT' },
  },
  TSLA: {
    hyperliquid: { symbol: 'xyz:TSLA' },
    lighter: { symbol: 'TSLA', id: 112 },
    arcus: { symbol: 'TSLA-USD' },
    binance: { symbol: 'TSLAUSDT' },
    bitget: { symbol: 'TSLAUSDT' },
  },
  GOOGL: {
    hyperliquid: { symbol: 'xyz:GOOGL' },
    lighter: { symbol: 'GOOGL', id: 116 },
    arcus: { symbol: 'GOOGL-USD' },
    binance: { symbol: 'GOOGLUSDT' },
    bitget: { symbol: 'GOOGLUSDT' },
  },
  COIN: {
    hyperliquid: { symbol: 'xyz:COIN' },
    lighter: { symbol: 'COIN', id: 109 },
    arcus: { symbol: 'COIN-USD' },
    binance: { symbol: 'COINUSDT' },
    bitget: { symbol: 'COINUSDT' },
  },
  HOOD: {
    hyperliquid: { symbol: 'xyz:HOOD' },
    lighter: { symbol: 'HOOD', id: 108 },
    arcus: { symbol: 'HOOD-USD' },
    binance: { symbol: 'HOODUSDT' },
    bitget: { symbol: 'HOODUSDT' },
  },
  SPY: {
    lighter: { symbol: 'SPY', id: 128 },
    arcus: { symbol: 'SPY-USD' },
    binance: { symbol: 'SPYUSDT' },
    bitget: { symbol: 'SPYUSDT' },
  },
};

export const SUPPORTED_ASSETS = Object.keys(MARKETS);

/** Parse `?assets=BTC,nvda` → ['BTC','NVDA'], deduped. Returns unknown names separately. */
export function parseAssets(param: string | null): { assets: string[]; unknown: string[] } {
  if (!param || !param.trim()) return { assets: [...DEFAULT_ASSETS], unknown: [] };
  const names = [...new Set(param.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))];
  return {
    assets: names.filter((a) => a in MARKETS),
    unknown: names.filter((a) => !(a in MARKETS)),
  };
}
