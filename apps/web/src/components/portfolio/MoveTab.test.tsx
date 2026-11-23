/**
 * The Move tab (v12): the target list, before → after, the approvals a fit needs, the send-time check that a fresh plan
 * still matches what the owner saw, and the transaction it sends. Nudges put the move one tap away.
 */
import {
  accountAbi,
  accountFactoryAbi,
  accountMigrateMarketTx,
  getMarket,
  planMoveMarket,
  positionMetrics,
  usdToOraclePrice,
  type MarketSnapshot,
  type SignedAuthorization,
} from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";
import { accountV12, dV12, galaxy, owner, thesis } from "../../lib/curated.testkit";
import { moveTargetRows } from "../../lib/moveMarket";
import { HELD, quoter, snapAt } from "../trade/world.testkit";
import { NudgeLine } from "./MoveNudge";
import { assertMoveMatches, moveApprovals, MovePreview, MoveTargetList } from "./MoveTab";

const nvda = getMarket(dV12, "NVDA");
const E6 = 10n ** 6n;
const at = (market: typeof galaxy, over: Partial<MarketSnapshot> = {}): MarketSnapshot =>
  snapAt(10, { market, oraclePrice: usdToOraclePrice(market, 180), accountVersion: 12, ...over });
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("the target list", () => {
  const reads = { priced: { NVDA: at(nvda), "NVDA-galaxy": at(galaxy, { borrowApy: 0.041 }), "NVDA-thesis": at(thesis, { liquidity: 10n * E6 }) }, unpriced: {}, failed: [] };
  const rows = moveTargetRows({ d: dV12, from: nvda, position: HELD, source: "account", reads });

  it("names each market with its LLTV, rate and what it can lend, and says why one can't be picked", () => {
    const html = renderToStaticMarkup(<MoveTargetList rows={rows} value="NVDA-galaxy" onChange={() => {}} loanDecimals={6} />);
    const t = text(html);
    expect(t).toContain("NVDA Galaxy");
    expect(t).toMatch(/62\.5% LLTV, \d\.\d× max/);
    expect(t).toContain("4.10%");
    expect(t).toContain("NVDA Thesis Not enough USDG to borrow there");
    // Thesis's radio is disabled; Galaxy's is the one checked.
    expect(html.match(/disabled=""/g)?.length).toBe(1);
    expect(html.match(/checked=""/g)?.length).toBe(1);
    expect(html).toContain('role="radiogroup"');
  });

  it("says so when no other market takes the collateral", () => {
    expect(text(renderToStaticMarkup(<MoveTargetList rows={[]} value={null} onChange={() => {}} loanDecimals={6} />))).toContain("No other market takes this position.");
  });
});

describe("a move that fits a lower LLTV", () => {
  const from = at(nvda, { borrowApy: 0.08 });
  const to = at(thesis, { borrowApy: 0.05 });
  const plan = () => planMoveMarket({ from, to, position: HELD, source: "account", wallet: { loan: 10_000n * E6, collateral: 0n }, quoter });

  it("pays down from the wallet by default, approving the account for that and a hair of headroom", async () => {
    const p = await plan();
    expect(p.fit).toBe("walletLoan");
    expect(p.blocked).toBeNull();
    const amount = p.args.pullLoan + (p.args.pullLoan * 50n + 9_999n) / 10_000n;
    const needs = moveApprovals(p, thesis, { loan: 0n, collateral: 0n }, accountV12.address);
    expect(needs).toEqual([{ token: thesis.loan.address, symbol: "USDG", amount, unlimited: false, spender: accountV12.address, hint: "What the move pulls, plus 0.5%" }]);
    // Already approved enough: nothing to approve.
    expect(moveApprovals(p, thesis, { loan: amount, collateral: 0n }, accountV12.address)).toEqual([]);
  });

  it("shows before → after: market, rate (cheaper in green), LTV and a free move", async () => {
    const p = await plan();
    const before = { label: "NVDA", metrics: positionMetrics(nvda, HELD, from.oraclePrice), debt: HELD.debt, collateral: HELD.collateral, borrowApy: 0.08 };
    const after = { label: "NVDA Thesis", metrics: p.after.metrics, debt: p.after.debt, collateral: p.after.collateral, borrowApy: p.after.borrowApy };
    const html = renderToStaticMarkup(<MovePreview before={before} after={after} market={thesis} fee="Free" />);
    const t = text(html);
    expect(t).toContain("Market NVDA → to NVDA Thesis");
    expect(t).toContain("Borrow APY 8.00% → to 5.00%");
    expect(t).toContain("skate9 fee Free");
    expect(html).toContain("text-up");
  });

  it("refuses a fresh plan that pulls more than approved, or fits another way", async () => {
    const p = await plan();
    expect(() => assertMoveMatches(p, p)).not.toThrow();
    // A little more (interest since the preview) stays inside the headroom approved; past it, the build refuses.
    const bit = { ...p, approvals: [{ ...p.approvals[0]!, amount: p.approvals[0]!.amount + 1_000n }] };
    expect(() => assertMoveMatches(p, bit)).not.toThrow();
    const more = { ...p, approvals: [{ ...p.approvals[0]!, amount: (p.approvals[0]!.amount * 101n) / 100n }] };
    expect(() => assertMoveMatches(p, more)).toThrow("Price moved. Check the new preview.");
    expect(() => assertMoveMatches(p, { ...p, fit: "sell" })).toThrow("Price moved. Check the new preview.");
    expect(() => assertMoveMatches(p, { ...p, blocked: "liquidity" })).toThrow("Price moved. Check the new preview.");
  });

  it("sends migrateMarket from the account, NVDA to NVDA Thesis, with the pay-down", async () => {
    const p = await plan();
    const tx = accountMigrateMarketTx({ deployment: dV12, account: accountV12, from: nvda, to: thesis }, p.args, { source: accountV12.address });
    expect(tx.to).toBe(accountV12.address);
    const call = decodeFunctionData({ abi: accountAbi, data: tx.data });
    expect(call.functionName).toBe("migrateMarket");
    const args = (call.args as unknown as [{ from: unknown; to: unknown; source: string; pullLoan: bigint; sell: bigint; maxFeeBps: number }])[0];
    expect(args.from).toEqual(nvda.params);
    expect(args.to).toEqual(thesis.params);
    expect(args.source).toBe(accountV12.address);
    expect(args.pullLoan).toBe(p.args.pullLoan);
    expect(args.sell).toBe(0n);
    // The account's own position pays no fee.
    expect(args.maxFeeBps).toBe(0);
  });

  it("from the wallet: the account (deployed in the same call if needed) uses the two signatures, capped at the fee shown", async () => {
    const p = await planMoveMarket({ from, to: at(galaxy), position: HELD, source: "wallet", quoter });
    expect(p.fees.walletFee > 0n).toBe(true);
    const sig = (isAuthorized: boolean, nonce: bigint): SignedAuthorization => ({
      authorization: { authorizer: owner, authorized: accountV12.address, isAuthorized, nonce, deadline: 1n },
      signature: { v: 27, r: `0x${"11".repeat(32)}`, s: `0x${"22".repeat(32)}` },
    });
    const tx = accountMigrateMarketTx({ deployment: dV12, account: { ...accountV12, deployed: false }, from: nvda, to: galaxy }, p.args, {
      source: owner,
      allow: sig(true, 0n),
      revoke: sig(false, 1n),
    });
    expect(tx.to).toBe(dV12.accounts!.factory);
    expect(decodeFunctionData({ abi: accountFactoryAbi, data: tx.data }).functionName).toBe("createAndCall");
    expect(p.args.maxFeeBps).toBe(10);
  });
});

describe("nudges, one tap from the move", () => {
  const to = { market: thesis } as never;

  it("a closing market says where to go, and can't be dismissed", () => {
    const html = renderToStaticMarkup(<NudgeLine nudge={{ reason: "delisted", saving: -0.01, to }} from={nvda} onMove={() => {}} onDismiss={() => {}} />);
    expect(text(html)).toContain("Market closing. Move to NVDA Thesis.");
    expect(html).not.toContain("Dismiss");
    expect(html).not.toContain("text-up");
  });

  it("a cheaper market's saving is green, with a dismiss", () => {
    const html = renderToStaticMarkup(<NudgeLine nudge={{ reason: "cheaper", saving: 0.021, to }} from={nvda} onMove={() => {}} onDismiss={() => {}} />);
    expect(text(html)).toContain("Save 2.1% on NVDA. Move?");
    expect(html).toContain('aria-label="Dismiss"');
    expect(html).toContain("text-up");
    // No middle dots, no pills: plain words.
    expect(html).not.toContain("·");
  });
});

describe("joining the account's own position on the new market", () => {
  it("plans on the merged position and says it joins", async () => {
    const from = at(nvda);
    const existing = { collateral: 10n * 10n ** 18n, debt: 200n * E6, borrowShares: 200n * 10n ** 12n };
    const p = await planMoveMarket({ from, to: at(galaxy), position: HELD, existing, source: "account", quoter });
    expect(p.existing?.collateral).toBe(existing.collateral);
    expect(p.after.collateral).toBe(HELD.collateral + existing.collateral);
    const side = (s: typeof p.after, label: string) => ({ label, metrics: s.metrics, debt: s.debt, collateral: s.collateral, borrowApy: s.borrowApy });
    const html = renderToStaticMarkup(
      <MovePreview before={side(p.before, "NVDA")} after={side(p.after, "NVDA Galaxy")} joins={side(p.existing!, "NVDA Galaxy")} market={galaxy} fee="Free" />,
    );
    const t = text(html);
    expect(t).toContain("Joins your NVDA Galaxy position");
    expect(t).toContain("10 NVDA, $200.00 debt there now.");
    expect(t).toContain("Collateral 100 NVDA → to 110 NVDA");
  });

  it("says nothing of it when there's none there", () => {
    const side = { label: "NVDA", metrics: null, debt: 0n, collateral: 10n ** 18n, borrowApy: 0 };
    expect(text(renderToStaticMarkup(<MovePreview before={side} after={side} market={galaxy} fee="Free" />))).not.toContain("Joins");
  });
});
