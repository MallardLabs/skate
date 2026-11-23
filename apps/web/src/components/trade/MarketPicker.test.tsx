/**
 * The market list picks markets by key: a curator's market on an asset another market lends against too is its own
 * row, named by its curator with its LLTV, while the existing markets look as they did.
 */
import { getMarket, usdToOraclePrice } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { dV12, galaxy, thesis } from "../../lib/curated.testkit";
import { MarketPicker } from "./MarketPicker";
import { snapAt } from "./world.testkit";

const nvda = getMarket(dV12, "NVDA");
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const at = (m: typeof galaxy) => snapAt(10, { market: m, oraclePrice: usdToOraclePrice(m, 180) });

describe("the market list with curators' markets (v12)", () => {
  const html = renderToStaticMarkup(
    <MarketPicker
      markets={[nvda, galaxy, thesis]}
      snaps={{ NVDA: at(nvda), "NVDA-galaxy": at(galaxy), "NVDA-thesis": at(thesis) }}
      funding={undefined}
      current="NVDA-galaxy"
      onSelect={() => {}}
      onBack={() => {}}
    />,
  );

  it("names each NVDA market and its LLTV, the 77% one as before", () => {
    const t = text(html);
    expect(t).toContain("NVDA NVIDIA");
    expect(t).toContain("NVDA Galaxy 62.5% LLTV");
    expect(t).toContain("NVDA Thesis 38.5% LLTV");
  });

  it("keys each option by its market, so three NVDA rows are three options", () => {
    expect(html.match(/role="option"/g)?.length).toBe(3);
    expect(html).toMatch(/id="[^"]*-opt-NVDA-galaxy"/);
    expect(html.match(/aria-selected="true"/g)?.length).toBe(1);
  });
});
