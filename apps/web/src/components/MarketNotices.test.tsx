/** The frozen-price notice promises only what holds (B:L-12): closing with USDG works, adding waits for the price. */
import { describe, expect, it } from "vitest";
import { snapAt } from "./trade/world.testkit";
import { frozenPriceText } from "./MarketNotices";

describe("frozen and paused prices (B:L-12)", () => {
  const paused = snapAt(10, { openCheck: "paused" });
  const stale = snapAt(10, { openCheck: "stale", priceStale: true });

  it("says closing with USDG works, not that every close does", () => {
    for (const snap of [paused, stale]) {
      for (const mode of ["open", "manage"] as const) {
        const t = frozenPriceText(snap, mode, null)!;
        expect(t.body).toContain("Closing with USDG always works.");
        expect(t.body).not.toMatch(/Closing always works/);
      }
    }
  });

  it("says adding leverage resumes when the price updates", () => {
    expect(frozenPriceText(stale, "manage", null)!.body).toBe("Adding leverage resumes when the price updates. Closing with USDG always works.");
    expect(frozenPriceText(stale, "open", "3h 12m")!.lead).toBe("Market closed, opens in 3h 12m");
  });

  it("stays quiet on a fresh price", () => {
    expect(frozenPriceText(snapAt(10), "open", null)).toBeNull();
  });
});
