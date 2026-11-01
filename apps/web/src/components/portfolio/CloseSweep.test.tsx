/**
 * A whole sale through a skate9 account settles whatever UniversalRouter holds of the collateral, so the two closes
 * that sell it all clear that route first: Close position with Receive USDG, and an unpriced market's Sell all. A
 * wallet's bundle and a sale that keeps some of the collateral settle exactly what they sell, and take no such step
 * (2026-10-29 final F-02). These render the real components and catch the job each button hands the runner.
 */
import {
  deployments,
  holdersOf,
  planClose,
  positionMetrics,
  predictAccount,
  readMarketSnapshot,
  type Holder,
  type UnpricedMarketSnapshot,
} from "@skate/sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeChain } from "../../lib/chain.testkit";
import type { PositionView, UnpricedView } from "../../lib/skate";
import type { TxJob } from "../../lib/tx";
import { HELD, quoter, snapAt } from "../trade/world.testkit";
import { CloseTab } from "./ManageTabs";
import { MarketReadStrip } from "./Unpriced";

const ui = vi.hoisted(() => ({
  /** Each button's click handler, by its label. */
  clicks: new Map<string, () => void>(),
  /** The tab's choices as the test sets them: each useState starting at a key starts at its value instead. */
  pick: new Map<unknown, unknown>(),
  /** What each Segmented shows, by its label: the choices did take. */
  shown: {} as Record<string, unknown>,
  jobs: [] as unknown[],
  unpriced: [] as unknown[],
}));

vi.mock("../../lib/skate", async (actual) => {
  const { deployments } = await import("@skate/sdk");
  const { quoter } = await import("../trade/world.testkit");
  return {
    ...(await actual<typeof import("../../lib/skate")>()),
    useNetwork: () => ({ chainId: 46630, deployment: deployments[46630], address: "0x48b8dEC6329b6514a56BF98aC2188602D4709cF7" }),
    // Never read: the jobs are caught before anything runs.
    useSkateClient: () => ({}),
    useQuoter: () => quoter,
    useRefreshSkate: () => () => {},
    useWalletState: () => ({
      data: { loanBalance: 10n ** 12n, loanAllowance: 10n ** 12n, collateralBalance: 0n, morphoNonce: 0n, adapterAuthorized: true },
    }),
    useHolderFeeSchedule: () => ({ data: { nextFeeBps: 0, nextFeeFrom: 0 }, isError: false }),
    useMarketReads: () => ({ data: { priced: {}, unpriced: {}, failed: [] } }),
    useUnpricedHoldings: () => ({ data: { views: [], unpriced: ui.unpriced, unpricedUnread: [], unreadMarkets: [] } }),
  };
});
vi.mock("../../lib/tx", async (actual) => ({
  ...(await actual<typeof import("../../lib/tx")>()),
  useTxRunner: () => ({
    steps: null,
    running: false,
    run: async (job: unknown) => {
      ui.jobs.push(job);
      return null;
    },
    reset: () => {},
  }),
}));
vi.mock("../ui", async (actual) => {
  const real = await actual<typeof import("../ui")>();
  const text = (n: ReactNode): string => (Array.isArray(n) ? n.map(text).join("") : typeof n === "string" || typeof n === "number" ? String(n) : "");
  return {
    ...real,
    Button: (p: Parameters<typeof real.Button>[0]) => {
      if (p.onClick) ui.clicks.set(text(p.children).trim(), p.onClick as () => void);
      return real.Button(p);
    },
    ActionButton: (p: Parameters<typeof real.ActionButton>[0]) => {
      ui.clicks.set(p.label, p.onClick);
      return null;
    },
    Segmented: (p: { label: string; value: unknown }) => {
      ui.shown[p.label] = p.value;
      return null;
    },
  };
});
// A static render can't click: the tab's Close with and Receive start at the test's choice, as if picked.
vi.mock("react", async (actual) => {
  const real = await actual<typeof import("react")>();
  return { ...real, useState: (init?: unknown) => real.useState(ui.pick.has(init) ? ui.pick.get(init) : init) };
});
// The preview's chart isn't what's under test.
vi.mock("./PayoffColumn", () => ({ PayoffColumn: () => null }));
vi.mock("./NetApyColumn", () => ({ NetApyColumn: () => null }));

const d = deployments[46630]!;
const nvda = d.markets.find((m) => m.symbol === "NVDA")!;
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const refs = holdersOf(d, owner);
const account: Holder = { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version };
const wallet: Holder = { kind: "wallet", address: owner };
const SWEEP = "Clear the swap route";

beforeEach(() => {
  ui.clicks.clear();
  ui.pick = new Map();
  ui.shown = {};
  ui.jobs = [];
});

const lastJob = () => ui.jobs.at(-1) as TxJob;

/** Close position on `holder`, closing with `method` and receiving `receive`, as a click on its button sends it. */
async function closeJob(holder: Holder, method: "swap" | "wallet", receive: "collateral" | "loan"): Promise<TxJob> {
  const snap = snapAt(10);
  const ref = refs.find((r) => r.role === (holder.kind === "wallet" ? "wallet" : "current"))!;
  const view: PositionView = { market: nvda, snap, position: HELD, holder, role: ref.role, ref, tradeFeeBps: holder.kind === "wallet" ? 0 : 10, key: "NVDA" };
  // CloseTab starts at Swap, receiving NVDA.
  ui.pick = new Map<unknown, unknown>([
    ["swap", method],
    ["collateral", receive],
  ]);
  const qc = new QueryClient();
  const render = () =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(CloseTab, { view, metrics: positionMetrics(nvda, HELD, snap.oraclePrice), trims: false, onBusy: () => {}, onShare: () => {}, onClosed: () => {} }),
      ),
    );
  render();
  // The sale's plan, as the query would have it: the planner on the same snapshot, tagged for the choice it's for.
  for (const q of qc.getQueryCache().findAll({ queryKey: ["plan-close"] })) {
    const [, , , choice, fee] = q.queryKey as [string, number, string, string, number];
    const plan = await planClose({ snap, position: HELD, receive: choice.split(":")[0] as "collateral" | "loan", tradeFeeBps: fee, quoter });
    qc.setQueryData(q.queryKey, { tag: `${choice}:${HELD.collateral}:${HELD.borrowShares}`, ...plan });
  }
  render();
  expect(ui.shown["Close with"]).toBe(method);
  if (method === "swap") expect(ui.shown.Receive).toBe(receive);
  ui.clicks.get("Close position")!();
  return lastJob();
}

describe("a whole close through the account clears the swap route first (2026-10-29 final F-02)", () => {
  it("clears it before selling the whole position for USDG", async () => {
    const job = await closeJob(account, "swap", "loan");
    expect(job.submitLabel).toBe("Close NVDA position");
    expect(job.sweep?.label).toBe(SWEEP);
  });

  it("doesn't on a sale that keeps the rest as NVDA, a repay from the wallet, or a wallet's own position", async () => {
    expect((await closeJob(account, "swap", "collateral")).sweep).toBeUndefined();
    expect((await closeJob(account, "wallet", "loan")).sweep).toBeUndefined();
    expect((await closeJob(wallet, "swap", "loan")).sweep).toBeUndefined();
  });
});

describe("selling all of a position with no price clears the swap route first (2026-10-29 final F-02)", () => {
  async function unpricedJobs(holder: Holder) {
    const snap = (await readMarketSnapshot(fakeChain({ oracleReverts: ["NVDA"] }).client, d, nvda)) as UnpricedMarketSnapshot;
    const ref = refs.find((r) => r.role === (holder.kind === "wallet" ? "wallet" : "current"))!;
    const view: UnpricedView = {
      market: nvda,
      snap,
      position: { collateral: 10n * 10n ** 18n, debt: 900n * 10n ** 6n, borrowShares: 900n * 10n ** 12n },
      holder,
      role: ref.role,
      ref,
      tradeFeeBps: holder.kind === "wallet" ? 0 : 10,
      key: "NVDA",
    };
    ui.unpriced = [view];
    const qc = new QueryClient();
    // The sale's quote, so Sell all shows: only its being there matters here.
    qc.setQueryDefaults(["plan-unpriced"], { initialData: { returned: 1n } });
    renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(MarketReadStrip)));
    ui.clicks.get("Sell all")!();
    const sell = lastJob();
    ui.clicks.get("Repay and close")!();
    return { sell, repay: lastJob() };
  }

  it("clears it before an account sells it all", async () => {
    const { sell, repay } = await unpricedJobs(account);
    expect(sell.submitLabel).toBe("Sell all NVDA");
    expect(sell.sweep?.label).toBe(SWEEP);
    // Repaying from the wallet sells nothing.
    expect(repay.sweep).toBeUndefined();
  });

  it("doesn't for a wallet's own position, whose bundle settles exactly what it sells", async () => {
    const { sell } = await unpricedJobs(wallet);
    expect(sell.submitLabel).toBe("Sell all NVDA");
    expect(sell.sweep).toBeUndefined();
  });
});
