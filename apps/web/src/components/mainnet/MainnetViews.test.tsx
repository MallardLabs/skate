import { robinhoodMainnetView, type MainnetMarketSnapshot, type MainnetOverview, type MainnetVaultSnapshot } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EarnView, MainnetPortfolio, MainnetTrade, VaultPanel } from "./MainnetViews";

/** The overview the views read (useMainnet), whether a wallet is connected, and what Hero was handed. */
const state = vi.hoisted(() => ({ q: { data: undefined, isError: false } as { data?: unknown; isError: boolean }, connected: false, hero: [] as unknown[] }));
vi.mock("../../lib/mainnet", () => ({ useMainnet: () => ({ ...state.q, refetch: () => {} }) }));
vi.mock("../../lib/funding", async (actual) => ({
  ...(await actual<typeof import("../../lib/funding")>()),
  useFunding: () => ({ data: undefined, isError: false, isPending: true }),
}));
vi.mock("wagmi", async (actual) => ({ ...(await actual<typeof import("wagmi")>()), useAccount: () => ({ address: undefined, isConnected: state.connected }) }));
vi.mock("../trade/Hero", async (actual) => ({
  ...(await actual<typeof import("../trade/Hero")>()),
  Hero: (p: { items: unknown }) => {
    state.hero.push(p.items);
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
  state.hero = [];
  state.q = { data: undefined, isError: false };
  state.connected = false;
});
afterAll(() => void (g.localStorage = before));

const [nvda, btc] = robinhoodMainnetView.markets as [(typeof robinhoodMainnetView.markets)[number], (typeof robinhoodMainnetView.markets)[number]];

/** Galaxy's NVDA market: the one Trade previews. */
const galaxy = robinhoodMainnetView.markets.find((m) => m.key === "NVDA-galaxy")!;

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
    unavailable: [],
    otherAssets: 0n,
    unlistedMarkets: [],
    adapterCap: 0n,
    performanceFee: 0,
    managementFee: 0,
    grossApy: 0.05,
    apy: 0.05,
  }) as MainnetVaultSnapshot;

/** Visible text, tags stripped. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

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

const nvdaSnap: MainnetMarketSnapshot = {
  market: nvda,
  timestamp: 1_790_000_000n,
  state: { totalSupplyAssets: 10n ** 12n, totalSupplyShares: 10n ** 18n, totalBorrowAssets: 10n ** 11n, totalBorrowShares: 10n ** 17n, lastUpdate: 0n, fee: 0n },
  borrowRatePerSecond: 1_000_000_000n,
  borrowApy: 0.03,
  supplyApy: 0.003,
  utilization: 0.1,
  liquidity: 9n * 10n ** 11n,
  oraclePrice: 180n * 10n ** 24n,
  price: 180,
  lltv: 0.385,
  maxLeverage: 1.6,
};
const overview = (o: Partial<MainnetOverview>): MainnetOverview => ({ markets: [], unavailable: [], vault: vault(null), wallet: null, ...o });

describe("a mainnet market that couldn't be read says so (2026-10-29 final N-10, F-09)", () => {
  it("Trade says NVDA couldn't be read instead of loading forever", () => {
    state.q = { data: overview({ unavailable: [{ market: galaxy, reason: "execution reverted" }] }), isError: false };
    const html = text(renderToStaticMarkup(<MainnetTrade />));
    expect(html).toContain("Couldn't read NVDA");
    expect(html).not.toContain("aria-busy");
  });

  it("Portfolio lists a position on a market it couldn't read", () => {
    state.connected = true;
    const wallet = { user: CURATOR, usdgBalance: 0n, vaultShares: 0n, vaultAssets: 0n, positions: [], unavailable: [{ market: nvda, supplyShares: 0n, borrowShares: 10n ** 12n, collateral: 10n ** 18n }] };
    state.q = { data: overview({ wallet: wallet as never }), isError: false };
    // Thesis's NVDA market, named by its curator: Galaxy's NVDA market shares the symbol.
    expect(text(renderToStaticMarkup(<MainnetPortfolio />))).toContain("NVDA Thesis Couldn't read this market. Retrying.");
  });

  it("the vault's panel keeps a market it couldn't read, with its share and no rate", () => {
    const v = { ...vault(null), unavailable: [{ market: btc, allocation: 10n ** 6n, supplied: 10n ** 6n, weight: 1 / 3, absoluteCap: 0n, relativeCap: 1 }] };
    const html = text(renderToStaticMarkup(<VaultPanel vault={v} minHeight={null} />));
    expect(html).toContain("Vintage BTC Couldn't read this market 33% Rate unknown");
  });
});

describe("Galaxy's and Thesis's NVDA markets, told apart by key (v12)", () => {
  const galaxySnap: MainnetMarketSnapshot = { ...nvdaSnap, market: galaxy, lltv: 0.625, maxLeverage: 2.4 };

  it("Trade previews Galaxy's market as NVDA and doesn't offer Thesis's", () => {
    state.q = { data: overview({ markets: [nvdaSnap, galaxySnap] }), isError: false };
    const html = text(renderToStaticMarkup(<MainnetTrade />));
    expect(html).toContain("Preview a leveraged long NVDA $180.00");
    expect(html).toContain("2.3×");
    expect(html).not.toContain("Thesis");
    expect(html).not.toContain("Galaxy");
  });

  it("Trade doesn't fall back to Thesis's market when Galaxy's isn't read", () => {
    state.q = { data: overview({ markets: [nvdaSnap] }), isError: false };
    expect(text(renderToStaticMarkup(<MainnetTrade />))).not.toContain("Preview a leveraged long");
  });

  it("Portfolio names each NVDA position by its curator", () => {
    state.connected = true;
    const pos = (market: typeof galaxy) => ({ market, supplyShares: 0n, supplied: 0n, borrowShares: 1n, debt: 10n ** 6n, collateral: 10n ** 18n, metrics: { collateralValue: 180n * 10n ** 6n } });
    const wallet = { user: CURATOR, usdgBalance: 0n, vaultShares: 0n, vaultAssets: 0n, positions: [pos(nvda), pos(galaxy)], unavailable: [] };
    state.q = { data: overview({ wallet: wallet as never }), isError: false };
    const html = text(renderToStaticMarkup(<MainnetPortfolio />));
    expect(html).toContain("NVDA Thesis");
    expect(html).toContain("NVDA Galaxy");
  });
});

describe("the remembered mainnet headline is shape-checked where it's read (2026-10-29 final N-6)", () => {
  const tampered = () => stored.set(`skate9:seen:hero:${robinhoodMainnetView.chainId}`, JSON.stringify({ t: Date.now(), v: "NVDA" }));

  it("while loading, a bad entry isn't handed to the headline", () => {
    tampered();
    renderToStaticMarkup(<MainnetTrade />);
    expect(state.hero).toEqual([]);
  });

  it("with the market read, a bad entry isn't either", () => {
    tampered();
    state.q = { data: overview({ markets: [{ ...nvdaSnap, market: galaxy }] }), isError: false };
    renderToStaticMarkup(<MainnetTrade />);
    expect(state.hero).toEqual([[]]);
  });
});

describe("mainnet amounts in the loan token's own decimals (2026-10-29 final D-07)", () => {
  it("values a position by its market's loan token", () => {
    state.connected = true;
    const market = { ...nvda, loan: { ...nvda.loan, decimals: 18 } };
    const E18 = 10n ** 18n;
    const position = { market, supplyShares: 1n, supplied: 5n * E18, borrowShares: 1n, debt: 2n * E18, collateral: E18, metrics: { collateralValue: 9n * E18 } };
    const wallet = { user: CURATOR, usdgBalance: 0n, vaultShares: 0n, vaultAssets: 0n, positions: [position], unavailable: [] };
    state.q = { data: overview({ wallet: wallet as never }), isError: false };
    const html = text(renderToStaticMarkup(<MainnetPortfolio />));
    expect(html).toContain("Lent $5.00");
    expect(html).toContain("Collateral $9.00");
    expect(html).toContain("Debt $2.00");
  });
});

describe("the vault's rate says what it leaves out (2026-10-29 final F-09)", () => {
  it("names a market it couldn't read under the APY", () => {
    const v = { ...vault(null), unavailable: [{ market: btc, allocation: 10n ** 6n, supplied: 10n ** 6n, weight: 1 / 3, absoluteCap: 0n, relativeCap: 1 }] };
    expect(text(renderToStaticMarkup(<EarnView vault={v} wallet={null} />))).toContain("Couldn't read Vintage BTC. The rate leaves it out.");
    expect(text(renderToStaticMarkup(<EarnView vault={vault(null)} wallet={null} />))).toContain("Variable rate, no lockup.");
  });
});
