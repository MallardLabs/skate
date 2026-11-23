/**
 * Activity rows show what each collateral change was worth in USD at its own block (B:QA-should-fix), a chunk order's
 * every fill at its own block's price (A:F-09), and name the Morpho adapter authorization for what it is (B:L-20).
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
    const texts = amountParts(item({}), () => usdToOraclePrice(nvda, 180)).map((p) => p.text);
    expect(texts[0]).toBe("+2 NVDA ($360.00)");
  });

  it("values what a liquidation seized", () => {
    const liq = item({ kind: "liquidation", liquidation: { liquidator: nvda.collateral.address, repaid: 100n * 10n ** 6n, seized: E18, badDebt: 0n } });
    expect(amountParts(liq, () => usdToOraclePrice(nvda, 180))[0]!.text).toBe("−1 NVDA seized ($180.00)");
  });

  it("shows token amounts alone until the price is known", () => {
    expect(amountParts(item({}))[0]!.text).toBe("+2 NVDA");
  });
});

describe("a chunk order's worth, each fill at its own price (A:F-09)", () => {
  const fill = (blockNumber: bigint) => ({ blockNumber, collateralDelta: E18, debtDelta: 0n, fee: 0n, feeCollateral: 0n });
  // Placed at block 100 with its first chunk, then filled at 101 and 102: one entry whose totals hold all three.
  const order = item({ collateralDelta: 3n * E18, debtDelta: 0n, chunks: { total: 3, parts: [], ended: true, fills: [fill(101n), fill(102n)] } });
  const usd = new Map([
    [100n, 100],
    [101n, 110],
    [102n, 120],
  ]);
  const priceAt = (b: bigint) => (usd.has(b) ? usdToOraclePrice(nvda, usd.get(b)!) : undefined);

  it("adds up each chunk at its own block's price", () => {
    expect(amountParts(order, priceAt)[0]!.text).toBe("+3 NVDA ($330.00)");
  });

  it("shows no value when a fill can't be priced, rather than a wrong one", () => {
    expect(amountParts(order, (b) => (b === 102n ? undefined : priceAt(b)))[0]!.text).toBe("+3 NVDA");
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

describe("a chunk order that ended early says what came back (2026-10-29 S-02)", () => {
  // v11 ends an order whose market's pool was replaced at its next fill, as a delisting does: the deposit comes back.
  const part = { chunk: 1, txHash: `0x${"cd".repeat(32)}` as const, amountIn: 100n * 10n ** 6n, collateral: E18 };
  const row = (refunded?: bigint) =>
    renderToStaticMarkup(
      <ActivityRow item={item({ chunks: { total: 3, parts: [part], ended: true, fills: [], ...(refunded && { refunded }) } })} chainId={46630} index={0} />,
    );

  it("names the refund next to where it stopped", () => {
    expect(row(200n * 10n ** 6n)).toContain("in 3 chunks, stopped at 1, $200.00 returned");
    expect(row()).toContain("in 3 chunks, stopped at 1<");
  });
});

describe("amounts in the market's own loan token (2026-10-29 final D-07)", () => {
  const E = (n: bigint, d: number) => n * 10n ** BigInt(d);
  // A loan token with 18 decimals, and Base's USDC: what the row says comes from the market, not a 6 or "USDG" literal.
  const wide = { ...nvda, loan: { ...nvda.loan, decimals: 18 } };
  const usdc = { ...nvda, loan: { ...nvda.loan, symbol: "USDC" } };

  it("borrows, repays and fees", () => {
    const texts = amountParts(item({ market: wide, debtDelta: E(180n, 18), fee: E(1n, 18) })).map((p) => p.text);
    expect(texts).toContain("180 USDG borrowed");
    expect(texts).toContain("1 USDG fee");
    expect(amountParts(item({ market: usdc })).map((p) => p.text)).toContain("180 USDC borrowed");
  });

  it("a liquidation and a move", () => {
    const liq = item({ market: wide, kind: "liquidation", liquidation: { liquidator: nvda.collateral.address, repaid: E(100n, 18), seized: E18, badDebt: E(2n, 18) } });
    expect(amountParts(liq).map((p) => p.text)).toEqual(["−1 NVDA seized", "100 USDG repaid", "2 USDG bad debt", expect.stringMatching(/^by /)]);
    const move = item({ market: wide, kind: "move", debtDelta: E(50n, 18) });
    expect(amountParts(move).map((p) => p.text)).toContain("50 USDG debt");
  });

  it("each chunk's price", () => {
    const part = { chunk: 1, txHash: `0x${"cd".repeat(32)}` as const, amountIn: E(100n, 18), collateral: E18 };
    const html = renderToStaticMarkup(<ActivityRow item={item({ market: wide, chunks: { total: 3, parts: [part], ended: false, fills: [] } })} chainId={46630} index={0} />);
    expect(html).toContain("at $100.00");
  });
});

describe("a move between markets (v12)", () => {
  const thesis = { ...nvda, key: "NVDA-thesis", curator: "Thesis", id: `0x${"aa".repeat(32)}` as const };
  const galaxy = { ...nvda, key: "NVDA-galaxy", curator: "Galaxy", id: `0x${"f5".repeat(32)}` as const };
  const E6 = 10n ** 6n;
  const moved = item({
    kind: "move",
    market: thesis,
    fromMarket: galaxy,
    collateralDelta: 10n * E18,
    debtDelta: 0n,
    marketMove: {
      fromId: galaxy.id,
      toId: thesis.id,
      source: nvda.collateral.address,
      collateral: 10n * E18,
      debt: 900n * E6,
      sold: E18,
      received: 179n * E6,
      pulledLoan: 100n * E6,
      pulledCollateral: 0n,
      borrowed: 621n * E6,
    },
  });

  it("titles it by where it went, with what it sold and pulled", () => {
    const html = renderToStaticMarkup(<ActivityRow item={moved} chainId={46630} index={0} />);
    expect(html).toContain("Moved to NVDA Thesis");
    expect(amountParts(moved).map((p) => p.text)).toEqual(["10 NVDA", "900 USDG debt", "sold 1 NVDA for 179 USDG", "100 USDG paid down", "from NVDA Galaxy"]);
  });

  it("names other rows on a curator's market by it", () => {
    const html = renderToStaticMarkup(<ActivityRow item={item({ market: galaxy })} chainId={46630} index={0} />);
    expect(html).toContain("Opened NVDA Galaxy");
  });
});
