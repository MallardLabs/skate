/**
 * The headlines Trade and Earn paint first come back from localStorage, which anything on this origin can write: every
 * page that reads one passes its shape check, so a bad entry is dropped instead of reaching the headline
 * (2026-10-29 final F-08; the follow-up review's N-6).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Route as EarnRoute } from "./earn";
import { Route as TradeRoute } from "./index";

/** What the headlines were handed. */
const seen = vi.hoisted(() => ({ hero: [] as { items: unknown; earn: unknown }[], earnApy: [] as unknown[], earnBest: [] as unknown[] }));
// The page's search: Earn's table without `m`, a strategy's card with it.
const search = vi.hoisted(() => ({ value: {} as Record<string, string> }));

vi.mock("@tanstack/react-router", async (actual) => ({
  ...(await actual<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: object) => ({ options, useSearch: () => search.value, useNavigate: () => () => {} }),
  useNavigate: () => () => {},
}));
vi.mock("../lib/skate", async (actual) => {
  const { deployments } = await import("@skate/sdk");
  const d = deployments[46630];
  return {
    ...(await actual<typeof import("../lib/skate")>()),
    useNetwork: () => ({ status: { kind: "ok", chainId: 46630, deployment: d }, chainId: 46630, deployment: d, isConnected: false }),
    useSnapshots: () => ({ data: undefined, isPending: true }),
  };
});
// Nothing live yet: the headlines show what was remembered.
vi.mock("../lib/funding", async (actual) => ({
  ...(await actual<typeof import("../lib/funding")>()),
  useFunding: () => ({ data: undefined, isError: false, isPending: true }),
}));
vi.mock("../lib/marketRates", () => ({ useMarketRates: () => undefined }));
vi.mock("../lib/yields", async (actual) => ({
  ...(await actual<typeof import("../lib/yields")>()),
  useNativeYields: () => () => ({ apy: 0.04, loading: true }),
}));
vi.mock("../components/earn/useEarnHeadline", () => ({ useEarnHeadline: () => null }));
vi.mock("../components/earn/useStrategies", () => ({ useStrategies: () => ({ rows: [], loading: true }) }));
vi.mock("../components/earn/StrategyTable", () => ({ StrategyTable: () => null }));
vi.mock("../components/earn/StrategyRail", () => ({ StrategyRail: () => null, StrategyChips: () => null }));
vi.mock("../components/trade/useTrade", async (actual) => ({
  ...(await actual<typeof import("../components/trade/useTrade")>()),
  useTrade: () => ({ amountRaw: 0n, settled: { lev: 3 }, lev: 3, limits: { recommendedMax: 5 }, snap: undefined, plan: undefined }),
}));
vi.mock("../components/trade/TradeWidget", () => ({ TradeWidget: () => null }));
vi.mock("../components/trade/PositionPanel", () => ({ PositionPanel: () => null }));
vi.mock("../components/earn/EarnWidget", () => ({ EarnWidget: () => null }));
vi.mock("../components/earn/EarnPanel", () => ({ EarnPanel: () => null }));
vi.mock("../components/trade/Hero", async (actual) => ({
  ...(await actual<typeof import("../components/trade/Hero")>()),
  Hero: (p: { items: unknown; earn: unknown }) => {
    seen.hero.push({ items: p.items, earn: p.earn });
    return null;
  },
  EarnLine: (p: { apy: unknown }) => {
    seen.earnBest.push(p.apy);
    return null;
  },
}));
vi.mock("../components/earn/EarnHero", () => ({
  EarnHero: (p: { apy: unknown }) => {
    seen.earnApy.push(p.apy);
    return null;
  },
}));

const stored = new Map<string, string>();
const g = globalThis as { localStorage?: unknown };
const before = g.localStorage;
g.localStorage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
};
afterEach(() => {
  stored.clear();
  seen.hero = [];
  seen.earnApy = [];
  seen.earnBest = [];
  search.value = {};
});
afterAll(() => void (g.localStorage = before));

const remember = (key: string, v: unknown) => stored.set(`skate9:seen:${key}`, JSON.stringify({ t: Date.now(), v }));
const page = (route: unknown) => {
  const Page = (route as { options: { component: () => ReactNode } }).options.component;
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Page)));
};

describe("Trade's headline (N-6)", () => {
  it("drops remembered reels and an Earn line that aren't the app's shape", () => {
    remember("hero:46630", "NVDA");
    remember("earn:46630", { symbol: "spUSDG", apy: "8%", lev: 5 });
    page(TradeRoute);
    expect(seen.hero).toEqual([{ items: [], earn: null }]);
    expect(stored.size).toBe(0);
  });

  it("keeps good ones", () => {
    const items = [{ symbol: "NVDA", lev: 3, save: 0.29 }];
    const earn = { symbol: "spUSDG", apy: 0.082, lev: 5 };
    remember("hero:46630", items);
    remember("earn:46630", earn);
    page(TradeRoute);
    expect(seen.hero).toEqual([{ items, earn }]);
  });
});

describe("Earn's headline (N-6)", () => {
  it("drops a remembered rate that isn't a number", () => {
    search.value = { m: "spUSDG" };
    remember("earn-apy:46630:spUSDG", "8%");
    page(EarnRoute);
    expect(seen.earnApy).toEqual([null]);
  });

  it("keeps a good one", () => {
    search.value = { m: "spUSDG" };
    remember("earn-apy:46630:spUSDG", 0.082);
    page(EarnRoute);
    expect(seen.earnApy).toEqual([0.082]);
  });
});

describe("Earn's table headline (N-6)", () => {
  it("drops a remembered best rate that isn't a number", () => {
    remember("earn-best:46630", "8%");
    page(EarnRoute);
    expect(seen.earnBest).toEqual([]);
  });

  it("keeps a good one", () => {
    remember("earn-best:46630", 0.096);
    page(EarnRoute);
    expect(seen.earnBest).toEqual([0.096]);
  });
});
