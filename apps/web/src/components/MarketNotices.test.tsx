/** The frozen-price notice promises only what holds (B:L-12): closing with USDG works, adding waits for the price. */
import { describe, expect, it } from "vitest";
import { NOW, snapAt } from "./trade/world.testkit";
import { feeRise, feeRiseText, frozenPriceText } from "./MarketNotices";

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

describe("a closed stock market comes from the session calendar, not the feed's age (2026-10-24 lead 13)", () => {
  it("says the market is closed while the calendar does, though the last close is recent and the guard takes it", () => {
    const weekend = snapAt(10, { priceUpdatedAt: Number(NOW) - 4 * 3600, priceStale: false, openCheck: "ok" });
    expect(frozenPriceText(weekend, "open", "1d 2h")).toEqual({
      lead: "Market closed, opens in 1d 2h",
      body: "Prices are from the last close. NVDA can jump when the market opens.",
    });
  });

  it("says nothing in session while the feed is within its heartbeat, however long since its last round", () => {
    const quiet = snapAt(10, { priceUpdatedAt: Number(NOW) - 20 * 3600, priceStale: false, openCheck: "ok" });
    expect(frozenPriceText(quiet, "open", null)).toBeNull();
  });

  it("calls a price past its heartbeat in session frozen, not closed", () => {
    const dead = snapAt(10, { priceUpdatedAt: Number(NOW) - 30 * 3600, priceStale: true, openCheck: "ok" });
    expect(frozenPriceText(dead, "open", null)).toEqual({
      lead: "NVDA price frozen until the next update",
      body: "Its last price is over a day old. NVDA can jump when it updates.",
    });
    expect(frozenPriceText({ ...dead, openCheck: "stale" }, "open", null)!.body).toBe("Opening resumes when the price updates. Closing with USDG always works.");
  });
});

describe("a scheduled fee increase shows before it lands (B:L-14)", () => {
  const snap = snapAt(10);
  const now = Number(snap.timestamp);

  it("says when skate9's fee rises, and to what", () => {
    const rise = feeRise({ nextFeeBps: 20, nextFeeFrom: now + 3 * 86_400 }, snap);
    expect(rise).toEqual({ bps: 20, from: now + 3 * 86_400 });
    expect(feeRiseText(rise!, "UTC")).toBe(`Fee rises to 0.2% on ${new Date((now + 3 * 86_400) * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`);
  });

  it("stays quiet with nothing scheduled, a cut, or an increase already in force", () => {
    expect(feeRise({ nextFeeBps: 0, nextFeeFrom: 0 }, snap)).toBeNull();
    expect(feeRise({ nextFeeBps: 5, nextFeeFrom: now + 86_400 }, snap)).toBeNull();
    expect(feeRise({ nextFeeBps: 20, nextFeeFrom: now }, snap)).toBeNull();
  });
});
