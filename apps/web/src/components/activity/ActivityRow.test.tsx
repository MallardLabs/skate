/**
 * Activity rows show what each collateral change was worth in USD at its own block (B:QA-should-fix), and name the
 * Morpho adapter authorization for what it is (B:L-20).
 */
import { usdToOraclePrice, type ActivityItem } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { nvda } from "../trade/world.testkit";
import { ActivityRow, amountParts } from "./ActivityRow";

const E18 = 10n ** 18n;
const item = (over: Partial<ActivityItem>): ActivityItem => ({
  kind: "open",
  txHash: `0x${"cd".repeat(32)}`,
  blockNumber: 100n,
  market: nvda,
  collateralDelta: 2n * E18,
  debtDelta: 180n * 10n ** 6n,
  ...over,
});

describe("USD values on Activity (B:QA-should-fix)", () => {
  it("values a collateral change at its block's oracle price", () => {
    const texts = amountParts(item({}), usdToOraclePrice(nvda, 180)).map((p) => p.text);
    expect(texts[0]).toBe("+2 NVDA ($360.00)");
  });

  it("values what a liquidation seized", () => {
    const liq = item({ kind: "liquidation", liquidation: { liquidator: nvda.collateral.address, repaid: 100n * 10n ** 6n, seized: E18, badDebt: 0n } });
    expect(amountParts(liq, usdToOraclePrice(nvda, 180))[0]!.text).toBe("−1 NVDA seized ($180.00)");
  });

  it("shows token amounts alone until the price is known", () => {
    expect(amountParts(item({}))[0]!.text).toBe("+2 NVDA");
  });
});

describe("the adapter authorization by name (B:L-20)", () => {
  it("says Morpho's adapter was allowed or turned off", () => {
    const row = (authorized: boolean) =>
      renderToStaticMarkup(<ActivityRow item={item({ kind: "authorize", market: undefined, authorized, collateralDelta: 0n, debtDelta: 0n })} chainId={46630} index={0} />);
    expect(row(true)).toContain("Allowed Morpho&#x27;s adapter");
    expect(row(false)).toContain("Turned off Morpho&#x27;s adapter");
    expect(row(true)).not.toContain("Enabled skate9");
  });
});
