/**
 * When a feed looks frozen (`priceStale`): past its heartbeat, not past half an hour. Robinhood Chain's feeds publish on a
 * 0.5% move or a 24 h heartbeat, so a quiet stock in session or a daily feed is a day old and still healthy; market hours
 * come from the session calendar (audit 2026-10-24, lead 13).
 */
import { describe, expect, it } from "vitest";
import { baseSepolia, chainProfile, robinhoodMainnet, robinhoodTestnet } from "../src/chains";
import { FEED_STALE_AFTER_S, feedLooksStale } from "../src/reads";

const NOW = 1_800_000_000n;
const HOUR = 3_600n;

describe("feedLooksStale", () => {
  it("leaves a Robinhood Chain feed a heartbeat old alone, on testnet and mainnet", () => {
    for (const id of [robinhoodTestnet.id, robinhoodMainnet.id]) {
      // NVDA's longest in-session gap in mainnet's recent rounds; cbBTC's and USDG's 24 h heartbeat; the grace.
      for (const age of [31n * 60n, 20n * HOUR, 24n * HOUR, 26n * HOUR]) expect(feedLooksStale(id, NOW, NOW - age)).toBe(false);
      expect(feedLooksStale(id, NOW, NOW - 26n * HOUR - 1n)).toBe(true);
    }
  });

  it("is the account guard's in-session age, and FEED_STALE_AFTER_S says the same", () => {
    expect(chainProfile(robinhoodTestnet.id).feedStaleAfterS).toBe(26 * 3600);
    expect(chainProfile(robinhoodMainnet.id).feedStaleAfterS).toBe(26 * 3600);
    expect(FEED_STALE_AFTER_S).toBe(26 * 3600);
  });

  it("keeps Base's own bound", () => {
    expect(feedLooksStale(baseSepolia.id, NOW, NOW - 6n * HOUR)).toBe(false);
    expect(feedLooksStale(baseSepolia.id, NOW, NOW - 6n * HOUR - 1n)).toBe(true);
  });
});
