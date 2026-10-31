/**
 * The simulator's P&L card and the Holding cost bar beside it charge the same interest for the same hold: compounded,
 * as the Compare page's loop cost is (2026-10-29 final D-15).
 */
import { describe, expect, it } from "vitest";
import { holdingCosts, simulate } from "./simMath";

const hold = { equity: 1_000, leverage: 3, holdDays: 365, borrowApr: 0.064 };

describe("the simulator's interest compounds like the holding cost beside it (D-15)", () => {
  it("charges $1,000 at 3x for a year at 6.4% what the Holding cost bar shows", () => {
    const r = simulate({ ...hold, move: 0, lltv: 0.77, price: 100 });
    const c = holdingCosts(undefined, { ...hold, swapBps: 30, tradeFeeBps: 10 });
    expect(r.interest).toBeCloseTo(2_000 * Math.expm1(0.064), 6);
    expect(r.interest).toBeCloseTo(c.loop, 6);
    // A flat price loses just the interest.
    expect(r.pnlUsd).toBeCloseTo(-r.interest, 6);
  });

  it("moves the liquidation line by the compounded debt", () => {
    const r = simulate({ ...hold, move: 0, lltv: 0.77, price: 100 });
    const debtEnd = 2 + 2 * Math.expm1(0.064);
    expect(r.liqDropEnd).toBeCloseTo(1 - debtEnd / (3 * 0.77), 9);
    expect(r.healthAt).toBeCloseTo((3 * 0.77) / debtEnd, 9);
  });

  it("charges nothing with no debt or no time", () => {
    expect(simulate({ ...hold, leverage: 1, move: 0, lltv: 0.77, price: 100 }).interest).toBe(0);
    expect(simulate({ ...hold, holdDays: 0, move: 0, lltv: 0.77, price: 100 }).interest).toBe(0);
  });
});
