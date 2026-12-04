import type { FundingResponse, SkateDeployment, Venue, VenueFunding } from "@skate/sdk";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { FUNDING_API_URL, FUNDING_FIXTURE } from "./env";
import { safeHref } from "./safeHref";
import { FUNDING_ASSET, useNetwork } from "./skate";

/** The worker's funding feed alone: one fast request. The venues it couldn't reach are still marked failed. */
export async function fetchWorkerFunding(assets: string[], signal: AbortSignal): Promise<FundingResponse> {
  if (FUNDING_FIXTURE) return fundingFixture();
  const get = (list: string[]) =>
    fetch(`${FUNDING_API_URL}/v1/funding?assets=${list.join(",")}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { accept: "application/json" },
    });
  let res = await get(assets);
  // A worker that predates a newly listed market rejects the whole request; ask again for what it supports.
  if (res.status === 400) {
    const supported = ((await res.json().catch(() => null)) as { supported?: string[] } | null)?.supported;
    const known = assets.filter((a) => supported?.includes(a));
    if (known.length) res = await get(known);
  }
  if (!res.ok) throw new Error(`Funding feed returned HTTP ${res.status}`);
  const body = (await res.json()) as FundingResponse;
  if (!body || typeof body !== "object" || !body.assets) throw new Error("Funding feed returned an unexpected shape");
  return safeLinks(body);
}

/** The worker's feed with the venues it couldn't reach fetched from here: every venue, in one answer. */
export async function fetchFunding(assets: string[], signal: AbortSignal): Promise<FundingResponse> {
  const body = await fetchWorkerFunding(assets, signal);
  return FUNDING_FIXTURE ? body : safeLinks(await fillBlockedVenues(body));
}

/** Venue links render as hrefs: anything but http(s) becomes "" (no link). */
function safeLinks(body: FundingResponse): FundingResponse {
  const assets = Object.fromEntries(
    Object.entries(body.assets).map(([asset, rows]) => [
      asset,
      rows.map((r) => ({ ...r, marketUrl: (typeof r.marketUrl === "string" && safeHref(r.marketUrl)) || "" })),
    ]),
  );
  return { ...body, assets };
}

/**
 * Binance and Bitget refuse requests from Cloudflare Workers but answer browsers (CORS `*`), so when the worker reports
 * one of them as failed, fetch it directly from here with the worker's own venue adapters. Lazy-loaded so the adapters
 * only ship to the browser when needed.
 */
const blockedVenues = (body: FundingResponse) =>
  Object.entries(body.assets).flatMap(([asset, rows]) =>
    rows.filter((r) => r.error && (r.venue === "binance" || r.venue === "bitget")).map((r) => [asset, r.venue] as const),
  );

async function fillBlockedVenues(body: FundingResponse): Promise<FundingResponse> {
  const blocked = blockedVenues(body);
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

/** The perp assets a deployment's markets compare against (the app's three before one is known). */
export function fundingAssets(deployment: SkateDeployment | undefined): string[] {
  const assets = [...new Set((deployment?.markets ?? []).map((m) => FUNDING_ASSET[m.symbol]).filter((a): a is string => !!a))].sort();
  if (!assets.length) assets.push("BTC", "MSTR", "NVDA");
  return assets;
}

const fundingSource = FUNDING_FIXTURE ? "fixture" : FUNDING_API_URL;

/** The worker's feed as a query: main.tsx starts it with the page, so it is usually back before the trade page mounts. */
export const fundingQuery = (assets: string[]) => ({
  queryKey: ["funding", fundingSource, assets.join(",")] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchWorkerFunding(assets, signal),
  staleTime: 60_000,
});

/**
 * Live perp funding for every listed market. Errors are expected (worker offline) and rendered as "unavailable".
 *
 * Two steps, so nothing waits on the slowest venue: the worker's feed shows as soon as it answers, then the venues
 * that refuse the worker (Binance, Bitget) are fetched from the browser and the numbers settle. Through a refetch the
 * last full answer stays up until the next one is whole.
 */
export function useFunding() {
  const { deployment } = useNetwork();
  const assets = fundingAssets(deployment);
  const feed = useQuery({ ...fundingQuery(assets), refetchInterval: 120_000, retry: 1 });
  const partial = feed.data;
  const full = useQuery({
    queryKey: ["funding-full", fundingSource, assets.join(","), feed.dataUpdatedAt],
    enabled: !!partial && blockedVenues(partial).length > 0,
    queryFn: async () => safeLinks(await fillBlockedVenues(partial!)),
    staleTime: Infinity,
    retry: 0,
    // The last whole answer for these same assets (never another network's).
    placeholderData: (prev, last) => (last?.queryKey[2] === assets.join(",") ? keepPreviousData(prev) : undefined),
  });
  return full.data ? ({ ...feed, data: full.data } as typeof feed) : feed;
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
  ETH: [
    ["hyperliquid", "ETH", "https://app.hyperliquid.xyz/trade/ETH", 0.1051, 0.0982, 0.094, 1],
    ["lighter", "ETH", "https://app.lighter.xyz/trade/ETH", 0.0876, 0.0851, 0.082, 1],
    ["binance", "ETHUSDT", "https://www.binance.com/en/futures/ETHUSDT", 0.0712, 0.0688, 0.066, 8],
    ["bitget", "ETHUSDT", "https://www.bitget.com/futures/usdt/ETHUSDT", 0.0767, 0.0741, 0.071, 8],
  ],
  SP500: [
    ["hyperliquid", "xyz:SP500", "https://app.hyperliquid.xyz/trade/xyz:SP500", 0.0412, 0.0436, 0.045, 1],
    ["lighter", "US500", "https://app.lighter.xyz/trade/US500", 0.0438, 0.0447, 0.046, 1],
    ["bitget", "SP500USDT", "https://www.bitget.com/futures/usdt/SP500USDT", 0.0548, 0.0533, 0.052, 8],
  ],
  ...Object.fromEntries(
    (
      [
        ["TSLA", 0.1612, 0.1544, 0.149],
        ["AAPL", 0.0613, 0.0598, 0.058],
        ["AMZN", 0.0701, 0.0689, 0.067],
        ["META", 0.0745, 0.0722, 0.07],
        ["COIN", 0.1438, 0.1391, 0.135],
        ["HOOD", 0.1533, 0.1472, 0.142],
        ["MSFT", 0.0587, 0.0571, 0.056],
        ["SPCX", 0.1726, 0.1655, 0.159],
      ] as const
    ).map(([a, now, d7, d30]): [string, Row[]] => [
      a,
      [
        ["hyperliquid", `xyz:${a}`, `https://app.hyperliquid.xyz/trade/xyz:${a}`, now, d7, d30, 1],
        ["lighter", a, `https://app.lighter.xyz/trade/${a}`, now * 1.12, d7 * 1.1, d30 * 1.1, 1],
        ["binance", `${a}USDT`, `https://www.binance.com/en/futures/${a}USDT`, now * 0.86, d7 * 0.88, d30 * 0.9, 8],
      ],
    ]),
  ),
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
 * The worker's view of Robinhood's 24/5 stock schedule. Informational only: what an account may do comes from the
 * factory's price guard (`openCheck`). Silently absent when the worker isn't reachable.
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
