/**
 * A read-only view of Robinhood Chain mainnet: Morpho Blue, a curation vault (Morpho Vault V2) and its two USDG
 * markets, and Galaxy's NVDA/USDG market beside Thesis's. skate9 has no contracts on mainnet, so this is its own small config rather than a SkateDeployment, and
 * nothing here builds a transaction. Who runs the vault (its name, owner and curator) is read from chain, not assumed.
 */
import { BaseError, encodeAbiParameters, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { irmAbi, morphoAbi, morphoMarketV1AdapterV2Abi, oracleAbi, tokenAbi, vaultV2Abi } from "./abis";
import { robinhoodMainnet, type MarketParams } from "./deployments";
import {
  accrue,
  maxLeverage,
  rateToApr,
  rateToApy,
  supplyApy,
  toAssetsDown,
  toAssetsUp,
  toHuman,
  utilization,
  type MarketState,
} from "./math";
import { oraclePriceToUsd, positionMetrics, type PositionMetrics } from "./position";

export interface MainnetMarket {
  /**
   * Short name for the UI: "NVDA", "Vintage BTC (Oct 30)". The token's own symbol is `collateral.symbol`. Several
   * curators' markets can share it; `key` tells them apart.
   */
  symbol: string;
  /** Unique within the view ("NVDA-thesis", "NVDA-galaxy"). Absent: the symbol. */
  key?: string;
  /** Who curates the market, for display ("Thesis", "Galaxy"). Absent: none named. */
  curator?: string;
  /** False for a market the view's vault doesn't supply (read for positions and rates only). Absent: the vault's. */
  inVault?: boolean;
  id: Hex;
  params: MarketParams;
  collateral: { address: Address; symbol: string; decimals: number };
  loan: { address: Address; symbol: "USDG"; decimals: 6 };
  /** False where there is no swap venue to loop through: the market is only reached through the vault. */
  leverageable: boolean;
  /** Maturity date (YYYY-MM-DD) of a fixed-term collateral, or null. */
  matures: string | null;
}

export interface MainnetView {
  chainId: number;
  morpho: Address;
  irm: Address;
  usdg: Address;
  /** The curation vault and the adapter that supplies it to Morpho markets. */
  vault: { address: Address; adapter: Address };
  /**
   * Curators the app may name, by address. A vault whose curator isn't listed is shown by its on-chain name and
   * addresses only. Empty until a curator confirms its address.
   */
  curators: { address: Address; name: string }[];
  markets: MainnetMarket[];
}

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address;
const IRM = "0x2BD3d5965B26B51814AC95127B2b80dD6CcC0fa1" as Address;
const loan = { address: USDG, symbol: "USDG", decimals: 6 } as const;

/** Robinhood Chain mainnet, as the app reads it. Ids and params checked against Morpho's idToMarketParams. */
export const robinhoodMainnetView: MainnetView = {
  chainId: robinhoodMainnet.id,
  morpho: "0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010",
  irm: IRM,
  usdg: USDG,
  vault: {
    address: "0x9B7703dC4C0c48896cA07c78d1EE434788079495",
    adapter: "0xDa38A2316277Bdabff082891a76216903Ea6855a",
  },
  curators: [],
  markets: [
    {
      symbol: "NVDA",
      key: "NVDA-thesis",
      curator: "Thesis",
      id: "0xaa5c15428a5532e10f6ef598ff1bfcaffe41f3c3b37247399adb35a1cb5702e2",
      params: {
        loanToken: USDG,
        collateralToken: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
        oracle: "0x37CF511fA79B8446f1C23D6a81Df117F28240bE0",
        irm: IRM,
        lltv: 385_000_000_000_000_000n,
      },
      collateral: { address: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", symbol: "NVDA", decimals: 18 },
      loan,
      // The vault lends here, but Trade doesn't offer it: NVDA longs preview on Galaxy's market.
      leverageable: false,
      matures: null,
    },
    {
      symbol: "Vintage BTC (Oct 30)",
      id: "0x139019e926388812624c4692cbc4e972cff408f41c07fc61c31f02ad8c4f0ed6",
      params: {
        loanToken: USDG,
        collateralToken: "0x2A1211CF1D9e8a60a8AdAd0C5DcA2f925A5CDb2F",
        oracle: "0x01939ea5792C7E53d08D404b2Eb68B7C17ADAb02",
        irm: IRM,
        lltv: 980_000_000_000_000_000n,
      },
      collateral: {
        address: "0x2A1211CF1D9e8a60a8AdAd0C5DcA2f925A5CDb2F",
        symbol: "MEZO-BTC-TST-LUSD999-015D-261030",
        decimals: 6,
      },
      loan,
      leverageable: false,
      matures: "2026-10-30",
    },
    {
      // Galaxy's NVDA/USDG market: same NVDA, USDG, oracle and IRM as Thesis's, at a 62.5% LLTV. Thesis's vault doesn't
      // supply it.
      symbol: "NVDA",
      key: "NVDA-galaxy",
      curator: "Galaxy",
      id: "0xf5ff7d546af5e72f3912d2aa723088fd0bf66fddc158714995637714d9db6e4c",
      params: {
        loanToken: USDG,
        collateralToken: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
        oracle: "0x37CF511fA79B8446f1C23D6a81Df117F28240bE0",
        irm: IRM,
        lltv: 625_000_000_000_000_000n,
      },
      collateral: { address: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", symbol: "NVDA", decimals: 18 },
      loan,
      leverageable: true,
      matures: null,
      inVault: false,
    },
  ],
};

/** A mainnet market's key: its own, or its symbol. */
export const mainnetMarketKey = (m: Pick<MainnetMarket, "key" | "symbol">): string => m.key ?? m.symbol;

/**
 * The market named `keyOrSymbol` (case-insensitive): the one whose key it is, else the only one with that short name or
 * token symbol. A name several markets share ("NVDA") throws: name it by key.
 */
export function getMainnetMarket(view: MainnetView, keyOrSymbol: string): MainnetMarket {
  const s = keyOrSymbol.toLowerCase();
  const byKey = view.markets.find((x) => mainnetMarketKey(x).toLowerCase() === s);
  if (byKey) return byKey;
  const named = view.markets.filter((x) => x.symbol.toLowerCase() === s || x.collateral.symbol.toLowerCase() === s);
  if (named.length > 1) throw new Error(`${keyOrSymbol} names several markets: use a key (${named.map(mainnetMarketKey).join(", ")})`);
  if (!named[0]) throw new Error(`Unknown market ${keyOrSymbol}`);
  return named[0];
}

/** The markets the view's vault supplies (every market but those marked `inVault: false`). */
export const vaultMarkets = (view: Pick<MainnetView, "markets">): MainnetMarket[] => view.markets.filter((m) => m.inVault !== false);

const MARKET_PARAMS_TUPLE = {
  type: "tuple",
  components: [
    { name: "loanToken", type: "address" },
    { name: "collateralToken", type: "address" },
    { name: "oracle", type: "address" },
    { name: "irm", type: "address" },
    { name: "lltv", type: "uint256" },
  ],
} as const;

/** Morpho Blue's market id: keccak256 of the ABI-encoded MarketParams. */
export const marketIdOf = (p: MarketParams): Hex => keccak256(encodeAbiParameters([MARKET_PARAMS_TUPLE], [p]));

/** The Vault V2 cap id covering everything an adapter allocates. */
export const adapterCapId = (adapter: Address): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }, { type: "address" }], ["this", adapter]));

/**
 * The Vault V2 cap ids a MorphoMarketV1AdapterV2 reports for a market (its `ids(marketParams)`): the adapter as a
 * whole, every market with this collateral, and the market itself. The vault keeps an allocation and caps per id.
 */
export function vaultCapIds(adapter: Address, p: MarketParams): { adapter: Hex; collateral: Hex; market: Hex } {
  return {
    adapter: adapterCapId(adapter),
    collateral: keccak256(
      encodeAbiParameters([{ type: "string" }, { type: "address" }], ["collateralToken", p.collateralToken]),
    ),
    market: keccak256(
      encodeAbiParameters([{ type: "string" }, { type: "address" }, MARKET_PARAMS_TUPLE], ["this/marketParams", adapter, p]),
    ),
  };
}

export interface MainnetMarketSnapshot {
  market: MainnetMarket;
  /** Block timestamp the snapshot was taken at. */
  timestamp: bigint;
  /** Totals with interest accrued to `timestamp`. */
  state: MarketState;
  borrowRatePerSecond: bigint;
  borrowApy: number;
  supplyApy: number;
  utilization: number;
  /** USDG available to borrow. */
  liquidity: bigint;
  /** Morpho oracle price, scaled 1e36 (decimals-adjusted). */
  oraclePrice: bigint;
  /** USDG per whole collateral token. */
  price: number;
  lltv: number;
  /** Morpho's ceiling, 1 / (1 - LLTV). Only meaningful where `market.leverageable`. */
  maxLeverage: number;
}

const marketTuple = (r: readonly bigint[]): MarketState => ({
  totalSupplyAssets: r[0]!,
  totalSupplyShares: r[1]!,
  totalBorrowAssets: r[2]!,
  totalBorrowShares: r[3]!,
  lastUpdate: r[4]!,
  fee: r[5]!,
});

export async function readMainnetMarket(
  client: PublicClient,
  view: MainnetView,
  market: MainnetMarket,
): Promise<MainnetMarketSnapshot> {
  const [block, raw, oraclePrice] = await Promise.all([
    client.getBlock(),
    client.readContract({ address: view.morpho, abi: morphoAbi, functionName: "market", args: [market.id] }),
    client.readContract({ address: market.params.oracle, abi: oracleAbi, functionName: "price" }),
  ]);
  const stored = marketTuple(raw);
  const borrowRatePerSecond = await client.readContract({
    address: market.params.irm,
    abi: irmAbi,
    functionName: "borrowRateView",
    args: [market.params, stored],
  });
  const state = accrue(stored, borrowRatePerSecond, block.timestamp);
  return {
    market,
    timestamp: block.timestamp,
    state,
    borrowRatePerSecond,
    borrowApy: rateToApy(borrowRatePerSecond),
    supplyApy: supplyApy(borrowRatePerSecond, state),
    utilization: utilization(state),
    liquidity: state.totalSupplyAssets - state.totalBorrowAssets,
    oraclePrice,
    price: oraclePriceToUsd(market, oraclePrice),
    lltv: Number(market.params.lltv) / 1e18,
    maxLeverage: maxLeverage(market.params.lltv),
  };
}

/** A listed market whose reads failed (its oracle reverts, say): the rest of the view is read without it. */
export interface MainnetMarketUnavailable {
  market: MainnetMarket;
  /** The failed read's short message, for logs (viem's full message carries the request, RPC URL included). */
  reason: string;
}

export interface MainnetMarkets {
  /** The markets that read, in the view's order. */
  markets: MainnetMarketSnapshot[];
  unavailable: MainnetMarketUnavailable[];
}

/**
 * Every listed market, each read on its own: one market's failing read (a reverting oracle, IRM or market read) makes
 * that market unavailable, not the whole view.
 */
export async function readMainnetMarkets(client: PublicClient, view: MainnetView): Promise<MainnetMarkets> {
  const settled = await Promise.allSettled(view.markets.map((m) => readMainnetMarket(client, view, m)));
  const markets: MainnetMarketSnapshot[] = [];
  const unavailable: MainnetMarketUnavailable[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") markets.push(r.value);
    else unavailable.push({ market: view.markets[i]!, reason: shortReason(r.reason) });
  });
  return { markets, unavailable };
}

const shortReason = (e: unknown) => (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e));

const snapshotOf = (snaps: readonly MainnetMarketSnapshot[], m: MainnetMarket) =>
  snaps.find((s) => s.market.id.toLowerCase() === m.id.toLowerCase());

/**
 * A market's supply rate, per year and continuously compounded (what rateToApr gives for borrows): borrowers' rate
 * times utilization, less Morpho's fee.
 */
const supplyRate = (s: MainnetMarketSnapshot) => rateToApr(s.borrowRatePerSecond) * s.utilization * (1 - Number(s.state.fee) / 1e18);

export interface VaultAllocation {
  market: MainnetMarketSnapshot;
  /** The vault's book allocation to the market: what its caps are checked against. */
  allocation: bigint;
  /** USDG the adapter holds in the market now, with interest. */
  supplied: bigint;
  /** supplied / vault total assets. */
  weight: number;
  /** Most the vault may allocate to the market, in USDG. */
  absoluteCap: bigint;
  /** Most the vault may allocate to the market, as a fraction of its total assets (1: no limit). */
  relativeCap: number;
}

/**
 * The vault's allocation to a listed market whose own reads failed. The vault's reads of it need no price, so its
 * share of the vault is still known; its rate isn't.
 */
export type UnavailableAllocation = Omit<VaultAllocation, "market"> & { market: MainnetMarket };

export interface MainnetVaultSnapshot {
  address: Address;
  /** The vault's own name and symbol. */
  name: string;
  symbol: string;
  owner: Address;
  /** The vault's curator, who sets its caps and fees. */
  curator: Address;
  /** The curator's name, only when `curator` is one the view lists (MainnetView.curators); null otherwise. */
  curatorName: string | null;
  /** Share decimals (USDG has 6). */
  decimals: number;
  /** USDG, with interest. */
  totalAssets: bigint;
  totalSupply: bigint;
  /** USDG per whole share. */
  sharePrice: number;
  /** USDG the vault holds itself, earning nothing. */
  idle: bigint;
  /** The listed markets that read. */
  allocations: VaultAllocation[];
  /**
   * The listed markets that couldn't be read (MainnetOverview.unavailable says why). What the vault holds in them earns
   * nothing in grossApy and apy, which then read low.
   */
  unavailable: UnavailableAllocation[];
  /** USDG neither idle nor in a listed market (another adapter, or a market this view doesn't know). */
  otherAssets: bigint;
  /** Markets the adapter supplies that this view doesn't list. */
  unlistedMarkets: Hex[];
  /** Adapter-level cap: the most the vault may put through the adapter, in USDG. */
  adapterCap: bigint;
  /** Fraction of interest the curator takes. */
  performanceFee: number;
  /** Fraction of assets the curator takes per year (a per-second rate, as Vault V2 charges it). */
  managementFee: number;
  /** The vault's APY before fees: the markets' supply rates weighted by what it holds in each, compounded. Idle earns nothing. */
  grossApy: number;
  /**
   * What a depositor earns at today's rates. Vault V2 accrues per second, keeping all but the performance fee's share of
   * the interest and paying the management fee out of assets, so the net rate is gross × (1 − performance) −
   * management, compounded once like grossApy.
   */
  apy: number;
}

/** Vault V2's curator role (vaultV2Abi reads the rest). */
const curatorAbi = parseAbi(["function curator() view returns (address)"]);

/**
 * Reads the vault, who runs it, its allocation per market and an APY estimate. Pass `markets` (readMainnetMarkets'
 * `markets`) to reuse snapshots already read; a listed market without one there counts as unavailable.
 */
export async function readMainnetVault(
  client: PublicClient,
  view: MainnetView,
  markets?: MainnetMarketSnapshot[],
): Promise<MainnetVaultSnapshot> {
  const { address, adapter } = view.vault;
  const v = <F extends "name" | "symbol" | "owner" | "decimals" | "totalAssets" | "totalSupply" | "performanceFee" | "managementFee">(
    functionName: F,
  ) => client.readContract({ address, abi: vaultV2Abi, functionName });
  const supplied = vaultMarkets(view);
  const capIds = supplied.map((m) => vaultCapIds(adapter, m.params));
  const [
    snaps,
    name,
    symbol,
    owner,
    curator,
    decimals,
    totalAssets,
    totalSupply,
    idle,
    performanceFee,
    managementFee,
    marketCount,
    adapterCap,
  ] = await Promise.all([
    markets ?? readMainnetMarkets(client, view).then((r) => r.markets),
    v("name"),
    v("symbol"),
    v("owner"),
    client.readContract({ address, abi: curatorAbi, functionName: "curator" }),
    v("decimals"),
    v("totalAssets"),
    v("totalSupply"),
    client.readContract({ address: view.usdg, abi: tokenAbi, functionName: "balanceOf", args: [address] }),
    v("performanceFee"),
    v("managementFee"),
    client.readContract({ address: adapter, abi: morphoMarketV1AdapterV2Abi, functionName: "marketIdsLength" }),
    client.readContract({ address, abi: vaultV2Abi, functionName: "absoluteCap", args: [adapterCapId(adapter)] }),
  ]);
  const [oneShare, allocated, perMarket] = await Promise.all([
    client.readContract({ address, abi: vaultV2Abi, functionName: "convertToAssets", args: [10n ** BigInt(decimals)] }),
    Promise.all(
      Array.from({ length: Number(marketCount) }, (_, i) =>
        client.readContract({ address: adapter, abi: morphoMarketV1AdapterV2Abi, functionName: "marketIds", args: [BigInt(i)] }),
      ),
    ),
    Promise.all(
      supplied.map((m, i) => {
        const id = capIds[i]!.market;
        return Promise.all([
          client.readContract({ address, abi: vaultV2Abi, functionName: "allocation", args: [id] }),
          client.readContract({ address: adapter, abi: morphoMarketV1AdapterV2Abi, functionName: "expectedSupplyAssets", args: [m.id] }),
          client.readContract({ address, abi: vaultV2Abi, functionName: "absoluteCap", args: [id] }),
          client.readContract({ address, abi: vaultV2Abi, functionName: "relativeCap", args: [id] }),
        ]);
      }),
    ),
  ]);

  const allocations: VaultAllocation[] = [];
  const unavailable: UnavailableAllocation[] = [];
  supplied.forEach((m, i) => {
    const [allocation, inMarket, absoluteCap, relativeCap] = perMarket[i]!;
    const held = {
      allocation,
      supplied: inMarket,
      weight: totalAssets === 0n ? 0 : Number(inMarket) / Number(totalAssets),
      absoluteCap,
      relativeCap: Number(relativeCap) / 1e18,
    };
    const snap = snapshotOf(snaps, m);
    if (snap) allocations.push({ market: snap, ...held });
    else unavailable.push({ market: m, ...held });
  });
  const inMarkets = [...allocations, ...unavailable].reduce((s, a) => s + a.supplied, 0n);
  const other = totalAssets - idle - inMarkets;
  const listed = new Set(supplied.map((m) => m.id.toLowerCase()));

  const perf = Number(performanceFee) / 1e18;
  const mgmt = rateToApr(managementFee);
  // In rate space, then compounded once: an APY less a simple management rate mixed two conventions.
  const grossRate = allocations.reduce((s, a) => s + a.weight * supplyRate(a.market), 0);
  const named = view.curators.find((c) => c.address.toLowerCase() === curator.toLowerCase());
  return {
    address,
    name,
    symbol,
    owner,
    curator,
    curatorName: named?.name ?? null,
    decimals,
    totalAssets,
    totalSupply,
    sharePrice: toHuman(oneShare, loan.decimals),
    idle,
    allocations,
    unavailable,
    otherAssets: other > 0n ? other : 0n,
    unlistedMarkets: allocated.filter((id) => !listed.has(id.toLowerCase())),
    adapterCap,
    performanceFee: perf,
    managementFee: mgmt,
    grossApy: Math.expm1(grossRate),
    apy: Math.expm1(grossRate * (1 - perf) - mgmt),
  };
}

export interface MainnetPosition {
  market: MainnetMarket;
  supplyShares: bigint;
  /** USDG supplied, with interest (rounded down, as a withdraw pays). */
  supplied: bigint;
  borrowShares: bigint;
  /** USDG owed, with interest (rounded up, as a repay charges). */
  debt: bigint;
  collateral: bigint;
  metrics: PositionMetrics;
}

/** The address's position in a listed market that couldn't be read: Morpho's raw record, with nothing to value it by. */
export interface UnavailablePosition {
  market: MainnetMarket;
  supplyShares: bigint;
  borrowShares: bigint;
  collateral: bigint;
}

export interface MainnetWalletSnapshot {
  user: Address;
  usdgBalance: bigint;
  vaultShares: bigint;
  /** USDG the vault shares redeem for now. */
  vaultAssets: bigint;
  /** The address's own Morpho position in each listed market that read (all zero when it has none). */
  positions: MainnetPosition[];
  /** Its position in each listed market that couldn't be read. */
  unavailable: UnavailablePosition[];
}

/**
 * A connected address's vault shares and Morpho positions. Pass `markets` (readMainnetMarkets' `markets`) to reuse
 * snapshots already read; a listed market without one there counts as unavailable.
 */
export async function readMainnetWallet(
  client: PublicClient,
  view: MainnetView,
  user: Address,
  markets?: MainnetMarketSnapshot[],
): Promise<MainnetWalletSnapshot> {
  const vault = view.vault.address;
  const [snaps, usdgBalance, vaultShares, raw] = await Promise.all([
    markets ?? readMainnetMarkets(client, view).then((r) => r.markets),
    client.readContract({ address: view.usdg, abi: tokenAbi, functionName: "balanceOf", args: [user] }),
    client.readContract({ address: vault, abi: vaultV2Abi, functionName: "balanceOf", args: [user] }),
    Promise.all(
      view.markets.map((m) =>
        client.readContract({ address: view.morpho, abi: morphoAbi, functionName: "position", args: [m.id, user] }),
      ),
    ),
  ]);
  const vaultAssets =
    vaultShares === 0n
      ? 0n
      : await client.readContract({ address: vault, abi: vaultV2Abi, functionName: "convertToAssets", args: [vaultShares] });

  const positions: MainnetPosition[] = [];
  const unavailable: UnavailablePosition[] = [];
  view.markets.forEach((market, i) => {
    const [supplyShares, borrowShares, collateral] = raw[i]!;
    const snap = snapshotOf(snaps, market);
    if (!snap) {
      unavailable.push({ market, supplyShares, borrowShares, collateral });
      return;
    }
    const { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares } = snap.state;
    const debt = toAssetsUp(borrowShares, totalBorrowAssets, totalBorrowShares);
    positions.push({
      market,
      supplyShares,
      supplied: toAssetsDown(supplyShares, totalSupplyAssets, totalSupplyShares),
      borrowShares,
      debt,
      collateral,
      metrics: positionMetrics(market, { collateral, debt }, snap.oraclePrice),
    });
  });
  return { user, usdgBalance, vaultShares, vaultAssets, positions, unavailable };
}

export interface MainnetOverview {
  /** The listed markets that read. */
  markets: MainnetMarketSnapshot[];
  /** The listed markets that couldn't be read, and why. The vault and the wallet are read without them. */
  unavailable: MainnetMarketUnavailable[];
  vault: MainnetVaultSnapshot;
  /** Null without a connected address. */
  wallet: MainnetWalletSnapshot | null;
}

/** Everything the mainnet view shows, reading each market once (and each on its own). */
export async function readMainnetOverview(client: PublicClient, view: MainnetView, user?: Address): Promise<MainnetOverview> {
  const { markets, unavailable } = await readMainnetMarkets(client, view);
  const [vault, wallet] = await Promise.all([
    readMainnetVault(client, view, markets),
    user ? readMainnetWallet(client, view, user, markets) : Promise.resolve(null),
  ]);
  return { markets, unavailable, vault, wallet };
}
