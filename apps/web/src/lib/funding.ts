import type { FundingResponse, Venue, VenueFunding } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { FUNDING_API_URL, FUNDING_FIXTURE } from "./env";

export const FUNDING_ASSETS = ["BTC", "NVDA", "MSTR"] as const;

async function fetchFunding(signal: AbortSignal): Promise<FundingResponse> {
  if (FUNDING_FIXTURE) return fundingFixture();
  const timeout = AbortSignal.timeout(8_000);
  const res = await fetch(`${FUNDING_API_URL}/v1/funding?assets=${FUNDING_ASSETS.join(",")}`, {
    signal: AbortSignal.any([signal, timeout]),
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Funding feed returned HTTP ${res.status}`);
  const body = (await res.json()) as FundingResponse;
  if (!body || typeof body !== "object" || !body.assets) throw new Error("Funding feed returned an unexpected shape");
  return fillBlockedVenues(body);
}

/**
 * Binance and Bitget refuse requests from Cloudflare Workers but answer browsers (CORS `*`), so when the worker reports
 * one of them as failed, fetch it directly from here with the worker's own venue adapters. Lazy-loaded so the adapters
 * only ship to the browser when needed.
 */
async function fillBlockedVenues(body: FundingResponse): Promise<FundingResponse> {
  const blocked = Object.entries(body.assets).flatMap(([asset, rows]) =>
    rows.filter((r) => r.error && (r.venue === "binance" || r.venue === "bitget")).map((r) => [asset, r.venue] as const),
  );
  if (!blocked.length) return body;
  const { fetchVenueFundingDirect } = await import("@skate/worker/client");
  const filled = await Promise.all(
    blocked.map(async ([asset, venue]) => {
      try {
        return (await fetchVenueFundingDirect(venue, asset)) as VenueFunding | null;
      } catch {
        return null;
      }
    }),
  );
  const assets = Object.fromEntries(
    Object.entries(body.assets).map(([asset, rows]) => [
      asset,
      rows.map((r) => filled.find((f) => f && f.asset === asset && f.venue === r.venue && !f.error) ?? r),
    ]),
  );
  return { ...body, assets };
}

/** Live perp funding from the Skate worker. Errors are expected (worker offline) and rendered as "unavailable". */
export function useFunding() {
  return useQuery({
    queryKey: ["funding", FUNDING_FIXTURE ? "fixture" : FUNDING_API_URL],
    queryFn: ({ signal }) => fetchFunding(signal),
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: 1,
  });
}

/** Venues with a usable rate for the holding period, best (cheapest for longs) first. */
export function usableVenues(rows: VenueFunding[] | undefined): VenueFunding[] {
  return (rows ?? []).filter((r) => r.apr30d !== null || r.apr7d !== null || r.currentApr !== null);
}

export const isFixture = FUNDING_FIXTURE;

/* ---------------- Dev fixture ---------------- */

type Row = [venue: Venue, symbol: string, url: string, now: number, d7: number, d30: number, intervalH: number];

const RATES: Record<string, Row[]> = {
  BTC: [
    ["hyperliquid", "BTC", "https://app.hyperliquid.xyz/trade/BTC", 0.0963, 0.0911, 0.088, 1],
    ["lighter", "BTC", "https://app.lighter.xyz/trade/BTC", 0.0876, 0.0852, 0.083, 1],
    ["arcus", "BTC-USD", "https://app.arcus.xyz/trade/BTC-USD", 0.1095, 0.1182, 0.121, 1],
    ["binance", "BTCUSDT", "https://www.binance.com/en/futures/BTCUSDT", 0.0548, 0.0531, 0.052, 8],
    ["bitget", "BTCUSDT", "https://www.bitget.com/futures/usdt/BTCUSDT", 0.0712, 0.0694, 0.068, 8],
  ],
  NVDA: [
    ["hyperliquid", "xyz:NVDA", "https://app.hyperliquid.xyz/trade/xyz:NVDA", 0.0438, 0.0487, 0.052, 1],
    ["lighter", "NVDA", "https://app.lighter.xyz/trade/NVDA", 0.0876, 0.0861, 0.085, 1],
    ["arcus", "NVDA-USD", "https://app.arcus.xyz/trade/NVDA-USD", 0.1752, 0.1803, 0.184, 1],
    ["binance", "NVDAUSDT", "https://www.binance.com/en/futures/NVDAUSDT", 0.0821, 0.0849, 0.087, 8],
    ["bitget", "NVDAUSDT", "https://www.bitget.com/futures/usdt/NVDAUSDT", 0.0767, 0.0788, 0.08, 8],
  ],
  MSTR: [
    ["hyperliquid", "xyz:MSTR", "https://app.hyperliquid.xyz/trade/xyz:MSTR", 0.1314, 0.1268, 0.125, 1],
    ["lighter", "MSTR", "https://app.lighter.xyz/trade/MSTR", 0.0876, 0.0852, 0.084, 1],
    ["arcus", "MSTR-USD", "https://app.arcus.xyz/trade/MSTR-USD", 0.1205, 0.1219, 0.123, 1],
    ["binance", "MSTRUSDT", "https://www.binance.com/en/futures/MSTRUSDT", 0.1095, 0.0987, 0.095, 8],
    ["bitget", "MSTRUSDT", "https://www.bitget.com/futures/usdt/MSTRUSDT", 0.1314, 0.1289, 0.127, 8],
  ],
};

export function fundingFixture(): FundingResponse {
  const now = Date.now();
  const hour = 3_600_000;
  const assets: Record<string, VenueFunding[]> = {};
  for (const [asset, rows] of Object.entries(RATES)) {
    assets[asset] = rows.map(([venue, symbol, marketUrl, currentApr, apr7d, apr30d, intervalHours]) => ({
      venue,
      asset,
      symbol,
      marketUrl,
      currentApr,
      apr7d,
      apr30d,
      intervalHours,
      nextFundingTime: Math.ceil(now / (intervalHours * hour)) * intervalHours * hour,
      markPrice: null,
      notes: ["Dev fixture: sample rates, not live"],
    }));
  }
  return { updatedAt: now, assets };
}

/* ---------------- Keeper status (optional) ---------------- */

interface KeeperFeedStatus {
  feed: string;
  marketOpen: boolean;
}
interface KeeperStatusResponse {
  updatedAt: number;
  feeds: KeeperFeedStatus[];
}

/**
 * The worker's view of Robinhood's 24/5 stock schedule. Informational only: the on-chain `priceStale` flag stays the
 * source of truth for the swap surcharge. Silently absent when the worker isn't reachable.
 */
export function useKeeperStatus() {
  return useQuery({
    queryKey: ["keeper-status", FUNDING_API_URL],
    enabled: !FUNDING_FIXTURE,
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const res = await fetch(`${FUNDING_API_URL}/v1/keeper/status`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as KeeperStatusResponse;
      return Object.fromEntries((body.feeds ?? []).map((f) => [f.feed.toUpperCase(), f.marketOpen])) as Record<string, boolean>;
    },
  });
}
