/**
 * The trade preview reads loan-token amounts in the token's own decimals, not USDG's 6 (2026-10-29 final R-3, a D-07
 * site), so a loan token with other decimals shows the same debt.
 */
import type { IncreasePlan, MarketSnapshot } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PositionPanel } from "./PositionPanel";
import { snapAt } from "./world.testkit";

/** The parts of a plan the panel reads, with every loan amount in `dec` decimals. */
const planIn = (dec: number) => {
  const unit = 10n ** BigInt(dec);
  return {
    args: { borrowAssets: 2_000n * unit, equityLoan: 1_000n * unit },
    preview: {
      metrics: { equity: 1_000n * unit, ltv: 0.6, healthFactor: 1.4 },
      debt: 2_000n * unit,
      oracleDeviationBps: 40,
      worstCaseSwapCost: 9n * unit,
      skateFee: 3n * unit,
    },
  } as unknown as IncreasePlan;
};

const render = (dec: number) => {
  const base = snapAt(10);
  const snap: MarketSnapshot = { ...base, market: { ...base.market, loan: { ...base.market.loan, decimals: dec } } };
  return renderToStaticMarkup(
    <PositionPanel
      snap={snap}
      plan={planIn(dec)}
      current
      lev={3}
      liqPrice={null}
      equityUsd={1_000}
      lltv={0.77}
      tradeFeeBps={10}
      cmp={null}
      costOpen={false}
      onCostOpen={() => {}}
    />,
  );
};

describe("the trade preview in the loan token's decimals (R-3)", () => {
  it("shows the same debt for an 18-decimal loan token as for a 6-decimal one", () => {
    const six = render(6);
    expect(six).toContain("2,000 USDG");
    expect(render(18)).toContain("2,000 USDG");
  });
});
