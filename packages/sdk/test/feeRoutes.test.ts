import { describe, expect, it } from "vitest";
import {
  bookRevenue,
  cheaperThanPerp,
  crossoverDays,
  FEE_ROUTES,
  matchingFeeBps,
  simulateFees,
  upfrontRoute,
} from "../src/feeRoutes";

// docs/fees.md: $1,000 at 3× NVDA, 60 days, 6% borrow, 5 bps pool fee, Hyperliquid at 5.78% funding and 4.5 bps taker.
const s = { equityUsd: 1000, leverage: 3, holdDays: 60, borrowApr: 0.06, swapCostBps: 5, lltv: 0.77 };
const hl = { fundingApr: 0.0578, takerFeeBps: 4.5 };

describe("fee placement", () => {
  const last = simulateFees(s, upfrontRoute(10, "last"));
  const first = simulateFees(s, upfrontRoute(10, "first"));

  it("borrowed on the last loop, the fee keeps the exposure whole and joins the debt", () => {
    expect(last.openFee).toBeCloseTo(3, 9);
    expect(last.exposureUsd).toBe(3000);
    expect(last.debtUsd).toBeCloseTo(2003, 9);
    expect(last.equityUsd).toBeCloseTo(997, 9);
    expect(last.leverage).toBeGreaterThan(3);
  });

  it("taken from the deposit, the fee shrinks the exposure by leverage × fee and keeps leverage", () => {
    expect(first.leverage).toBeCloseTo(3, 9);
    expect(first.openFee).toBeCloseTo(0.3 * first.equityUsd / 100, 9);
    expect(3000 - first.exposureUsd).toBeCloseTo(3 * first.openFee, 9);
  });

  it("the last loop carries leverage × fee more debt, so it pays interest on that", () => {
    expect(last.debtUsd - first.debtUsd).toBeCloseTo(3 * first.openFee + (last.openFee - first.openFee), 9);
    expect(last.interest - first.interest).toBeCloseTo((last.debtUsd - first.debtUsd) * 0.06 * (60 / 365), 9);
  });

  it("the last loop's extra exposure earns leverage × fee × the move, less its carry", () => {
    const up = { ...s, assetMove: 0.2 };
    const a = simulateFees(up, upfrontRoute(10, "last"));
    const b = simulateFees(up, upfrontRoute(10, "first"));
    const carry = a.interest - b.interest + a.swaps - b.swaps + a.closeFee - b.closeFee + a.openFee - b.openFee;
    expect(a.pnl - b.pnl).toBeCloseTo((a.exposureUsd - b.exposureUsd) * 0.2 - carry, 9);
    expect(a.pnl - b.pnl).toBeCloseTo(1.68, 2);
  });

  it("pnl is what the user takes out less what they put in", () => {
    const o = simulateFees({ ...s, assetMove: 0.1 }, upfrontRoute(5));
    const out = o.exposureUsd * 1.1 - o.debtUsd - o.interest - o.closeFee - o.swaps;
    expect(o.pnl).toBeCloseTo(out - (s.equityUsd - o.openFee) - o.openFee, 9);
  });
});

describe("against the perp (docs/fees.md table)", () => {
  it.each([
    [FEE_ROUTES.none, 0.27],
    [FEE_ROUTES.interestCut, 0.21],
    [upfrontRoute(5), 0.18],
  ])("route %# lands on the documented edge", (route, edge) => {
    expect(cheaperThanPerp(s, route, hl)).toBeCloseTo(edge, 2);
  });
});

describe("matching an interest cut", () => {
  it("a 10% cut over 60 days at 3× and 6% earns what 3.3 bps a side does", () => {
    expect(matchingFeeBps(s, 1000)).toBeCloseTo(3.29, 2);
  });

  it("5 bps a side earns more than a 10% cut until a hold of about three months", () => {
    expect(crossoverDays(3, 0.06, 1000, 5)).toBeCloseTo(91.25, 2);
  });
});

describe("book revenue (docs/fees.md, D = $10M)", () => {
  const book = { avgDebtUsd: 10e6, leverage: 3, holdDays: 60, borrowApr: 0.06 };
  it("a 10% cut earns $60k", () => expect(bookRevenue(book, FEE_ROUTES.interestCut).total).toBeCloseTo(60_000, 0));
  it("5 bps a side earns $91k", () => expect(bookRevenue(book, upfrontRoute(5)).total).toBeCloseTo(91_250, 0));
  it("adds and trims pay the fee too", () =>
    expect(bookRevenue({ ...book, modifyShare: 0.5 }, upfrontRoute(5)).total).toBeCloseTo(91_250 * 1.25, 0));
});
