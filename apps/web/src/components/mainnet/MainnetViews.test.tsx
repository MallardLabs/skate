import type { MainnetVaultSnapshot } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EarnView, VaultPanel } from "./MainnetViews";

const CURATOR = "0x6e80164ea60673D64d5d6228beb684a1274Bb017";

const vault = (curatorName: string | null): MainnetVaultSnapshot =>
  ({
    address: "0x9B7703dC4C0c48896cA07c78d1EE434788079495",
    name: "Test USDG Vault",
    symbol: "testUSDG",
    owner: CURATOR,
    curator: CURATOR,
    curatorName,
    decimals: 18,
    totalAssets: 3_000_000n,
    totalSupply: 3_000_000n,
    sharePrice: 1,
    idle: 3_000_000n,
    allocations: [],
    otherAssets: 0n,
    unlistedMarkets: [],
    adapterCap: 0n,
    performanceFee: 0,
    managementFee: 0,
    grossApy: 0.05,
    apy: 0.05,
  }) as MainnetVaultSnapshot;

/** Visible text, tags stripped. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("mainnet vault: who runs it comes from the chain (B:I-24)", () => {
  it("names no curator the chain doesn't confirm", () => {
    const html = renderToStaticMarkup(<VaultPanel vault={vault(null)} minHeight={null} />) + renderToStaticMarkup(<EarnView vault={vault(null)} wallet={null} />);
    expect(html).not.toMatch(/Thesis/);
    // The curator's address instead, short.
    expect(text(html)).toContain("0x6e80");
  });

  it("shows the vault's own name", () => {
    expect(text(renderToStaticMarkup(<EarnView vault={vault(null)} wallet={null} />))).toContain("Test USDG Vault");
  });

  it("names the curator once the view lists its address", () => {
    const html = renderToStaticMarkup(<VaultPanel vault={vault("Thesis")} minHeight={null} />);
    expect(text(html)).toContain("Thesis");
  });
});
