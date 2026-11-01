/**
 * Portfolio lists a position on a market whose oracle can't price it, with both closes that need no price, instead of
 * saying there's nothing there (2026-10-29 final F-01; the follow-up review's N-1).
 */
import { deployments, holdersOf, predictAccount, readMarketSnapshot, type UnpricedMarketSnapshot } from "@skate/sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { fakeChain } from "../lib/chain.testkit";
import type { UnpricedView } from "../lib/skate";
import { Route } from "./portfolio";

const OWNER = "0x48b8dEC6329b6514a56BF98aC2188602D4709cF7";
const state = vi.hoisted(() => ({ unpriced: [] as unknown[], unreadMarkets: [] as string[], partial: false, rows: [] as unknown[] }));

// The route outside a router: its search is empty and navigating does nothing.
vi.mock("@tanstack/react-router", async (actual) => {
  const { createElement } = await import("react");
  return {
    ...(await actual<typeof import("@tanstack/react-router")>()),
    createFileRoute: () => (options: object) => ({ options, useSearch: () => ({}), useNavigate: () => () => {} }),
    Link: ({ children }: { children?: ReactNode }) => createElement("a", null, children),
  };
});
vi.mock("../lib/skate", async (actual) => {
  const { deployments } = await import("@skate/sdk");
  const d = deployments[46630];
  return {
    ...(await actual<typeof import("../lib/skate")>()),
    useNetwork: () => ({ status: { kind: "ok", chainId: 46630, deployment: d }, chainId: 46630, deployment: d, isConnected: true, address: OWNER }),
    // No market with a price holds anything; the unpriced ones are the test's.
    usePositionRows: () => ({ data: state.rows, isError: false }),
    useHoldings: () => ({ data: state.partial }),
    useUnpricedHoldings: () => ({ data: { views: [], unpriced: state.unpriced, unpricedUnread: [], unreadMarkets: state.unreadMarkets } }),
    useMarketReads: () => ({ data: { priced: {}, unpriced: {}, failed: [] } }),
    usePermissions: () => ({ data: undefined }),
    useHolderFeeSchedule: () => ({ data: { nextFeeBps: 0, nextFeeFrom: 0 } }),
    useWalletState: () => ({ data: { loanBalance: 10_000n * 10n ** 6n, loanAllowance: 0n, morphoNonce: 0n, adapterAuthorized: false } }),
    useSkateClient: () => undefined,
    useQuoter: () => undefined,
    useRefreshSkate: () => () => {},
  };
});
vi.mock("../lib/pnl", async (actual) => ({ ...(await actual<typeof import("../lib/pnl")>()), useCostBasis: () => ({}) }));
vi.mock("../lib/tx", async (actual) => ({
  ...(await actual<typeof import("../lib/tx")>()),
  useTxRunner: () => ({ steps: null, running: false, run: async () => null, reset: () => {} }),
}));
vi.mock("../components/ShareSheet", () => ({ ShareSheet: () => null }));
vi.mock("../components/portfolio/PositionRow", () => ({ PositionRow: () => null }));

const d = deployments[46630]!;
const nvda = d.markets.find((m) => m.symbol === "NVDA")!;
const owner = getAddress(OWNER);
const Page = (Route as unknown as { options: { component: () => ReactNode } }).options.component;
const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Page)));

/** A position on NVDA, read while its oracle can't price it. */
const unpricedNvda = async (): Promise<UnpricedView> => ({
  market: nvda,
  snap: (await readMarketSnapshot(fakeChain({ oracleReverts: ["NVDA"] }).client, d, nvda)) as UnpricedMarketSnapshot,
  position: { collateral: 10n * 10n ** 18n, debt: 900n * 10n ** 6n, borrowShares: 900n * 10n ** 12n },
  holder: { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version },
  role: "current",
  ref: holdersOf(d, owner).find((r) => r.role === "current")!,
  tradeFeeBps: 10,
  key: "NVDA",
});

describe("Portfolio with positions only on a market with no price (N-1)", () => {
  it("lists the position with its two closes, not 'No positions yet'", async () => {
    state.unpriced = [await unpricedNvda()];
    const html = render();
    expect(html).toContain("No NVDA price right now");
    expect(html).toContain("Repay and close");
    expect(html).not.toContain("No positions yet");
  });

  it("says there's nothing only when no market holds anything, priced or not", () => {
    state.unpriced = [];
    expect(render()).toContain("No positions yet");
  });
});

describe("Portfolio never says there's nothing while something couldn't be read (R-1)", () => {
  it("leaves out 'No positions yet' while a market has never been read", () => {
    state.unpriced = [];
    state.unreadMarkets = ["NVDA"];
    expect(render()).not.toContain("No positions yet");
    state.unreadMarkets = [];
  });

  it("leaves it out while a holder couldn't be read", () => {
    state.partial = true;
    const html = render();
    expect(html).toContain("Couldn&#x27;t read all your positions");
    expect(html).not.toContain("No positions yet");
    state.partial = false;
  });
});

describe("Portfolio totals with a position on a market with no price (R-2)", () => {
  it("counts its debt, which needs no price, and says what the value leaves out", async () => {
    const snap = await readMarketSnapshot(fakeChain().client, d, nvda);
    const ref = holdersOf(d, owner).find((r) => r.role === "wallet")!;
    const priced = {
      key: "NVDA:wallet",
      market: nvda,
      snap,
      position: { collateral: 10n * 10n ** 18n, debt: 1_000n * 10n ** 6n, borrowShares: 1_000n * 10n ** 12n },
      holder: { kind: "wallet", address: owner },
      role: "wallet",
      ref,
      tradeFeeBps: 0,
    };
    state.rows = [priced];
    state.unpriced = [await unpricedNvda()];
    const html = render();
    // 1,000 on the priced row plus the 900 the unpriced one owes.
    expect(html).toContain("$1,900");
    expect(html).toContain("Equity and exposure leave out NVDA: no price right now.");
    state.rows = [];
    state.unpriced = [];
  });
});
