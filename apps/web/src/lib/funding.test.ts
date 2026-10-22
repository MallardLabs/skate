import type { FundingResponse, VenueFunding } from "@skate/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchFunding } from "./funding";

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
