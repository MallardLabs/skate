import type { FundingForecast, FundingResponse, VenueFunding } from "@skate/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchFunding, fundingFixture } from "./funding";

// The browser's own read of a venue the worker is blocked from: rates only, never a forecast.
vi.mock("@skate/worker/client", () => ({
  fetchVenueFundingDirect: async (venue: VenueFunding["venue"], asset: string) => ({ ...row(venue, "https://www.binance.com/en/futures/BTCUSDT"), asset, apr30d: 0.2 }),
}));

const row = (venue: VenueFunding["venue"], marketUrl: string): VenueFunding => ({
  venue,
  asset: "BTC",
  symbol: "BTC",
  marketUrl,
  currentApr: 0.1,
  apr7d: 0.1,
  apr30d: 0.1,
  intervalHours: 1,
  nextFundingTime: 0,
  markPrice: null,
  notes: [],
});

afterEach(() => vi.unstubAllGlobals());

describe("funding feed links (A:H667)", () => {
  it("keeps https venue links and blanks any other scheme", async () => {
    const body: FundingResponse = {
      updatedAt: 1,
      assets: {
        BTC: [
          row("hyperliquid", "https://app.hyperliquid.xyz/trade/BTC"),
          row("lighter", "javascript:alert(document.domain)"),
          row("arcus", "data:text/html,<script>alert(1)</script>"),
        ],
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
    const res = await fetchFunding(["BTC"], new AbortController().signal);
    expect(res.assets.BTC!.map((r) => r.marketUrl)).toEqual(["https://app.hyperliquid.xyz/trade/BTC", "", ""]);
    // The rates themselves are kept.
    expect(res.assets.BTC!.map((r) => r.currentApr)).toEqual([0.1, 0.1, 0.1]);
  });
});

describe("funding forecasts", () => {
  const forecast: FundingForecast = { asOf: 1, model: "test", horizons: { 365: { expected: 0.079, range: [0.051, 0.114] } } };

  it("keeps the worker's forecast on a venue the browser fills in", async () => {
    const blocked: VenueFunding = { ...row("binance", ""), currentApr: null, apr7d: null, apr30d: null, error: "fapi.binance.com HTTP 403", forecast };
    const body: FundingResponse = { updatedAt: 1, assets: { BTC: [row("hyperliquid", "https://app.hyperliquid.xyz/trade/BTC"), blocked] }, forecastAsOf: 1 };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
    const res = await fetchFunding(["BTC"], new AbortController().signal);
    const binance = res.assets.BTC!.find((r) => r.venue === "binance")!;
    expect(binance.apr30d).toBe(0.2);
    expect(binance.error).toBeUndefined();
    expect(binance.forecast).toEqual(forecast);
    expect(res.forecastAsOf).toBe(1);
  });

  it("gives the dev fixture sample forecasts, and Bitget none so the fallback shows", () => {
    const fx = fundingFixture();
    const rows = Object.values(fx.assets).flat();
    expect(rows.filter((r) => r.venue === "bitget").every((r) => !r.forecast)).toBe(true);
    const forecasts = rows.flatMap((r) => (r.forecast ? Object.values(r.forecast.horizons) : []));
    expect(forecasts.length).toBeGreaterThan(100);
    for (const h of forecasts) expect(h.range[0] <= h.expected && h.expected <= h.range[1]).toBe(true);
  });
});
