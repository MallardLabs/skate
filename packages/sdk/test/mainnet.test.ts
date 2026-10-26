import type { Address, Hex, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { robinhoodMainnet } from "../src/deployments";
import {
  getMainnetMarket,
  marketIdOf,
  readMainnetMarket,
  readMainnetOverview,
  readMainnetVault,
  readMainnetWallet,
  robinhoodMainnetView as view,
  vaultCapIds,
} from "../src/mainnet";
import { rateToApy, SECONDS_PER_YEAR, toAssetsUp, WAD } from "../src/math";

const NOW = 1_800_000_000n;
const USER = "0x00000000000000000000000000000000000000aA" as Address;
const OWNER = "0x6e80164ea60673D64d5d6228beb684a1274Bb017" as Address;
const [nvda, vintage] = view.markets as [(typeof view.markets)[0], (typeof view.markets)[0]];
const caps = view.markets.map((m) => vaultCapIds(view.vault.adapter, m.params));
const RATE = (WAD * 8n) / 100n / SECONDS_PER_YEAR; // ~8% APR borrow
const usdg = (x: number) => BigInt(x) * 10n ** 6n;

interface Fake {
  /** Morpho market() tuples by id; lastUpdate NOW, so nothing accrues. */
  markets?: Record<Hex, [bigint, bigint, bigint, bigint]>;
  positions?: Record<Hex, [bigint, bigint, bigint]>;
  vault?: Partial<Record<string, unknown>>;
  /** Per cap id: [allocation, absoluteCap, relativeCap]. */
  caps?: Record<Hex, [bigint, bigint, bigint]>;
  supplied?: Record<Hex, bigint>;
  adapterMarkets?: Hex[];
}

/** A client serving reads from `f`, recording each call as "address.functionName". */
function fakeClient(f: Fake) {
  const calls: string[] = [];
  const vaultReads: Record<string, unknown> = {
    name: "Test USDG Vault",
    symbol: "testUSDG",
    owner: OWNER,
    curator: OWNER,
    decimals: 18,
    totalAssets: 0n,
    totalSupply: 0n,
    performanceFee: 0n,
    managementFee: 0n,
    ...f.vault,
  };
  const client = {
    async getBlock() {
      return { timestamp: NOW };
    },
    async readContract({ address, functionName, args = [] }: { address: Address; functionName: string; args?: readonly unknown[] }) {
      calls.push(`${address}.${functionName}`);
      const a = address.toLowerCase();
      const arg = args[0] as Hex & bigint & Address;
      if (a === view.morpho.toLowerCase()) {
        if (functionName === "market") {
          const [sa, ss, ba, bs] = f.markets?.[arg] ?? [0n, 0n, 0n, 0n];
          return [sa, ss, ba, bs, NOW, 0n];
        }
        if (functionName === "position") return f.positions?.[arg] ?? [0n, 0n, 0n];
      }
      if (functionName === "price") return a === nvda.params.oracle.toLowerCase() ? 2189n * 10n ** 23n : 1023n * 10n ** 33n;
      if (functionName === "borrowRateView") return RATE;
      if (a === view.usdg.toLowerCase() && functionName === "balanceOf") return arg === USER ? usdg(5) : vaultReads.idle;
      if (a === view.vault.adapter.toLowerCase()) {
        if (functionName === "marketIdsLength") return BigInt(f.adapterMarkets?.length ?? 0);
        if (functionName === "marketIds") return f.adapterMarkets![Number(arg)];
        if (functionName === "expectedSupplyAssets") return f.supplied?.[arg] ?? 0n;
      }
      if (a === view.vault.address.toLowerCase()) {
        const cap = f.caps?.[arg] ?? [0n, 0n, WAD];
        if (functionName === "allocation") return cap[0];
        if (functionName === "absoluteCap") return cap[1];
        if (functionName === "relativeCap") return cap[2];
        if (functionName === "balanceOf") return vaultReads.userShares ?? 0n;
        // 1:1 shares scaled 1e12 (18 vs 6 decimals), as the live vault is today.
        if (functionName === "convertToAssets") return arg / 10n ** 12n;
        if (functionName in vaultReads) return vaultReads[functionName];
      }
      throw new Error(`unexpected read ${address}.${functionName}`);
    },
  };
  return { client: client as unknown as PublicClient, calls };
}

describe("mainnet config", () => {
  it("matches Morpho's ids and the adapter's cap ids", () => {
    for (const m of view.markets) expect(marketIdOf(m.params)).toBe(m.id);
    expect(view.chainId).toBe(robinhoodMainnet.id);
    expect(robinhoodMainnet.id).toBe(4663);
    // As the live adapter's ids(marketParams) returns them.
    expect(caps[0]).toEqual({
      adapter: "0xb9b097ca1b27df7f8f050e669664301202b71393e8a26f49a69b84a8bfe3b8d4",
      collateral: "0x4aa248015a97c643becdc5dd3f3388a60e80fe090bd8aa9b2bb7d86b3fc0a1f0",
      market: "0xd77ab33ca86573c65fb544b9d39381572ac099f181803b961556432b8bdc225e",
    });
    expect(caps[1]!.market).toBe("0x9db01302bcc1c9d4e8ef9ed18b52abc68d05079336dcfeb6539e93cacf8fac29");
  });

  it("finds a market by its short name or token symbol", () => {
    expect(getMainnetMarket(view, "nvda")).toBe(nvda);
    expect(getMainnetMarket(view, "MEZO-BTC-TST-LUSD999-015D-261030")).toBe(vintage);
    expect(vintage.leverageable).toBe(false);
    expect(() => getMainnetMarket(view, "TSLA")).toThrow();
  });
});

describe("readMainnetMarket", () => {
  it("reads totals, rates, price and leverage", async () => {
    const { client } = fakeClient({ markets: { [nvda.id]: [usdg(1000), usdg(1000) * 10n ** 6n, usdg(800), usdg(800) * 10n ** 6n] } });
    const s = await readMainnetMarket(client, view, nvda);
    expect(s.utilization).toBeCloseTo(0.8, 9);
    expect(s.liquidity).toBe(usdg(200));
    expect(s.borrowApy).toBeCloseTo(rateToApy(RATE), 12);
    expect(s.supplyApy).toBeCloseTo(rateToApy(RATE) * 0.8, 12);
    expect(s.price).toBeCloseTo(218.9, 9);
    expect(s.lltv).toBe(0.385);
    expect(s.maxLeverage).toBeCloseTo(1 / 0.615, 12);
  });

  it("prices a 6-decimal collateral", async () => {
    const { client } = fakeClient({});
    const s = await readMainnetMarket(client, view, vintage);
    expect(s.price).toBeCloseTo(1.023, 9);
    expect(s.utilization).toBe(0);
    expect(s.supplyApy).toBe(0);
  });
});

describe("readMainnetVault", () => {
  const unknown = `0x${"ab".repeat(32)}` as Hex;
  const fake: Fake = {
    markets: { [nvda.id]: [usdg(1000), usdg(1000) * 10n ** 6n, usdg(500), usdg(500) * 10n ** 6n] },
    vault: {
      totalAssets: usdg(1000),
      totalSupply: usdg(1000) * 10n ** 12n,
      idle: usdg(150),
      performanceFee: WAD / 10n,
      managementFee: (WAD / 100n) / SECONDS_PER_YEAR, // 1% a year
    },
    supplied: { [nvda.id]: usdg(800) },
    caps: {
      [caps[0]!.adapter]: [usdg(850), usdg(4000), WAD],
      [caps[0]!.market]: [usdg(790), usdg(2000), WAD / 2n],
    },
    adapterMarkets: [nvda.id, unknown],
  };

  it("weights the markets' supply APY by what the vault holds in each, net of fees", async () => {
    const { client } = fakeClient(fake);
    const v = await readMainnetVault(client, view);
    const [n, vin] = v.allocations;
    expect(n!.supplied).toBe(usdg(800));
    expect(n!.allocation).toBe(usdg(790));
    expect(n!.absoluteCap).toBe(usdg(2000));
    expect(n!.relativeCap).toBe(0.5);
    expect(n!.weight).toBeCloseTo(0.8, 12);
    expect(vin!.weight).toBe(0);
    expect(v.adapterCap).toBe(usdg(4000));
    expect(v.sharePrice).toBe(1);
    // 1000 total = 150 idle + 800 in NVDA + 50 somewhere this view doesn't list.
    expect(v.otherAssets).toBe(usdg(50));
    expect(v.unlistedMarkets).toEqual([unknown]);

    const marketApy = rateToApy(RATE) * 0.5;
    expect(v.grossApy).toBeCloseTo(0.8 * marketApy, 12);
    expect(v.managementFee).toBeCloseTo(0.01, 6);
    expect(v.apy).toBeCloseTo(0.8 * marketApy * 0.9 - 0.01, 6);
  });

  it("reuses market snapshots it is given", async () => {
    const { client, calls } = fakeClient(fake);
    const markets = await Promise.all(view.markets.map((m) => readMainnetMarket(client, view, m)));
    calls.length = 0;
    await readMainnetVault(client, view, markets);
    expect(calls.some((c) => c.endsWith(".market") || c.endsWith(".borrowRateView"))).toBe(false);
  });

  // Who runs the vault comes from chain: the view names a curator only once its address is confirmed.
  it("reads the vault's name, owner and curator from chain", async () => {
    const { client } = fakeClient(fake);
    const v = await readMainnetVault(client, view);
    expect(v.name).toBe("Test USDG Vault");
    expect(v.symbol).toBe("testUSDG");
    expect(v.owner).toBe(OWNER);
    expect(v.curator).toBe(OWNER);
    expect(v.curatorName).toBeNull();

    const named = { ...view, curators: [{ address: OWNER.toLowerCase() as Address, name: "Some Curator" }] };
    expect((await readMainnetVault(client, named)).curatorName).toBe("Some Curator");
  });

  it("earns nothing when everything is idle", async () => {
    const { client } = fakeClient({ vault: { totalAssets: usdg(3), totalSupply: usdg(3) * 10n ** 12n, idle: usdg(3) } });
    const v = await readMainnetVault(client, view);
    expect(v.apy).toBe(0);
    expect(v.otherAssets).toBe(0n);
    expect(v.unlistedMarkets).toEqual([]);
  });
});

describe("readMainnetWallet", () => {
  it("values vault shares and reads the address's own Morpho positions", async () => {
    const borrowShares = usdg(100) * 10n ** 6n;
    const { client } = fakeClient({
      markets: { [nvda.id]: [usdg(1000), usdg(1000) * 10n ** 6n, usdg(400), usdg(400) * 10n ** 6n] },
      positions: { [nvda.id]: [usdg(10) * 10n ** 6n, borrowShares, 2n * WAD] },
      vault: { userShares: 3n * WAD },
    });
    const w = await readMainnetWallet(client, view, USER);
    expect(w.usdgBalance).toBe(usdg(5));
    expect(w.vaultShares).toBe(3n * WAD);
    expect(w.vaultAssets).toBe(usdg(3));
    const [p, none] = w.positions;
    expect(p!.supplied).toBeLessThanOrEqual(usdg(10));
    expect(p!.supplied).toBeGreaterThan(usdg(10) - 2n);
    expect(p!.debt).toBe(toAssetsUp(borrowShares, usdg(400), usdg(400) * 10n ** 6n));
    expect(p!.collateral).toBe(2n * WAD);
    // 2 NVDA at 218.9 = 437.8 USDG, 38.5% LLTV, ~100 USDG owed.
    expect(p!.metrics.healthFactor).toBeCloseTo((437.8 * 0.385) / 100, 4);
    expect(none!.debt).toBe(0n);
    expect(none!.metrics.healthFactor).toBe(Number.POSITIVE_INFINITY);
  });

  it("skips the share conversion without shares", async () => {
    const { client, calls } = fakeClient({});
    const w = await readMainnetWallet(client, view, USER);
    expect(w.vaultAssets).toBe(0n);
    expect(calls.some((c) => c.endsWith(".convertToAssets"))).toBe(false);
  });
});

describe("readMainnetOverview", () => {
  it("reads each market once for the vault and the wallet", async () => {
    const { client, calls } = fakeClient({ vault: { totalAssets: usdg(3), totalSupply: usdg(3) * 10n ** 12n, idle: usdg(3) } });
    const o = await readMainnetOverview(client, view, USER);
    expect(o.markets).toHaveLength(2);
    expect(o.wallet?.user).toBe(USER);
    expect(calls.filter((c) => c.endsWith(".market"))).toHaveLength(2);
    expect((await readMainnetOverview(client, view)).wallet).toBeNull();
  });
});
