/**
 * Portfolio says which markets it couldn't read, and shows each position on a market with no price with its two
 * closes, instead of leaving every market on "Loading positions" (2026-10-29 final F-01).
 */
import { deployments, holdersOf, predictAccount, readMarketSnapshot, type UnpricedMarketSnapshot } from "@skate/sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { fakeChain } from "../../lib/chain.testkit";
import type { UnpricedView } from "../../lib/skate";
import { MarketReadStrip } from "./Unpriced";

const state = vi.hoisted(() => ({ failed: [] as string[], unpriced: [] as unknown[], unread: [] as string[], scheduleUnread: false }));
vi.mock("../../lib/skate", async (actual) => {
  const { deployments } = await import("@skate/sdk");
  return {
    ...(await actual<typeof import("../../lib/skate")>()),
    useNetwork: () => ({ chainId: 46630, deployment: deployments[46630], address: "0x48b8dEC6329b6514a56BF98aC2188602D4709cF7" }),
    useMarketReads: () => ({ data: { priced: {}, unpriced: {}, failed: state.failed } }),
    useUnpricedHoldings: () => ({ data: { views: [], unpriced: state.unpriced, unpricedUnread: state.unread, unreadMarkets: [] } }),
    useHolderFeeSchedule: () => (state.scheduleUnread ? { data: undefined, isError: true } : { data: { nextFeeBps: 0, nextFeeFrom: 0 }, isError: false }),
    useWalletState: () => ({ data: { loanBalance: 10_000n * 10n ** 6n, loanAllowance: 0n, morphoNonce: 0n, adapterAuthorized: false } }),
    useSkateClient: () => undefined,
    useQuoter: () => undefined,
    useRefreshSkate: () => () => {},
  };
});
vi.mock("../../lib/tx", async (actual) => ({
  ...(await actual<typeof import("../../lib/tx")>()),
  useTxRunner: () => ({ steps: null, running: false, run: async () => null, reset: () => {} }),
}));

const d = deployments[46630]!;
const nvda = d.markets.find((m) => m.symbol === "NVDA")!;
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MarketReadStrip)));

describe("Portfolio's markets it can't value (2026-10-29 final F-01)", () => {
  it("names the markets it couldn't read", () => {
    state.failed = ["MSTR"];
    state.unpriced = [];
    expect(render()).toContain("Couldn&#x27;t read MSTR. Retrying.");
  });

  it("shows a position on a market with no price, with its closes", async () => {
    const snap = (await readMarketSnapshot(fakeChain({ oracleReverts: ["NVDA"] }).client, d, nvda)) as UnpricedMarketSnapshot;
    const ref = holdersOf(d, owner).find((r) => r.role === "current")!;
    const view: UnpricedView = {
      market: nvda,
      snap,
      position: { collateral: 10n * 10n ** 18n, debt: 900n * 10n ** 6n, borrowShares: 900n * 10n ** 12n },
      holder: { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version },
      role: "current",
      ref,
      tradeFeeBps: 10,
      key: "NVDA",
    };
    state.failed = [];
    state.unpriced = [view];
    const html = render();
    expect(html).toContain("No NVDA price right now");
    expect(html).toContain("10 NVDA, 900.00 USDG owed, in your skate9 account.");
    expect(html).toContain("Repay 900.45 USDG from your wallet, get 9.99 NVDA back.");
    expect(html).toContain("Repay and close");
  });

  it("closes on today's fee when the fee schedule couldn't be read, and says so (F-10)", async () => {
    const snap = (await readMarketSnapshot(fakeChain({ oracleReverts: ["NVDA"] }).client, d, nvda)) as UnpricedMarketSnapshot;
    const ref = holdersOf(d, owner).find((r) => r.role === "current")!;
    state.failed = [];
    state.unpriced = [
      {
        market: nvda,
        snap,
        position: { collateral: 10n * 10n ** 18n, debt: 900n * 10n ** 6n, borrowShares: 900n * 10n ** 12n },
        holder: { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version },
        role: "current",
        ref,
        tradeFeeBps: 10,
        key: "NVDA",
      } satisfies UnpricedView,
    ];
    state.scheduleUnread = true;
    const html = render();
    expect(html).toContain("Couldn&#x27;t check for fee changes.");
    expect(html).toContain("Repay and close");
    state.scheduleUnread = false;
    expect(render()).not.toContain("fee changes");
  });

  it("shows nothing when every market read with a price", () => {
    state.failed = [];
    state.unpriced = [];
    expect(render()).toBe("");
  });
});
