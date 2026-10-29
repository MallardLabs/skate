import {
  accountAbi,
  accountFactoryAbi,
  DEFAULT_DEADLINE_SECONDS,
  deployments,
  FEED_STALE_AFTER_S,
  holdersOf,
  positionMetrics,
  readHolder,
  readHoldings,
  readMarketSnapshot,
  readWallet,
  marketQuoter,
  morphoAbi,
  preLiquidationAbi,
  tokenAbi,
  type Holder,
  type HolderRef,
  type HolderRole,
  type Holding,
  type MarketHoldings,
  type MarketSnapshot,
  type SkateDeployment,
  type SkateMarket,
  type TrimParams,
  type UserPosition,
  type WalletState,
} from "@skate/sdk";
import { useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { Address, Hex, PublicClient } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { ENABLE_LAB, FUNDING_API_URL, FUNDING_FIXTURE } from "./env";
import { chainLag, chunksHeld, fillPause, lastUsEquityClose, readSequencer, useNow, type CalendarEnd } from "./hours";
import { withLab } from "./lab";
import { useViewNetwork } from "./network";
import { viewChainId } from "./wagmi";

/** The SDK deployments, plus the dev-only LAB market when ENABLE_LAB. */
const appDeployments = ENABLE_LAB ? withLab(deployments) : deployments;

/** Market symbol → funding feed asset. */
export const FUNDING_ASSET: Record<string, string> = {
  cbBTC: "BTC",
  WETH: "ETH",
  NVDA: "NVDA",
  MSTR: "MSTR",
  TSLA: "TSLA",
  AAPL: "AAPL",
  AMZN: "AMZN",
  META: "META",
  COIN: "COIN",
  HOOD: "HOOD",
  // Base: Coinbase's stock tokens track the same shares; deSPXA, an S&P 500 fund, compares against S&P 500 index perps.
  NVDAc: "NVDA",
  AAPLc: "AAPL",
  AMZNc: "AMZN",
  METAc: "META",
  TSLAc: "TSLA",
  MSFTc: "MSFT",
  SPCXc: "SPCX",
  deSPXA: "SP500",
};

/** Longs trade "stock" and "crypto" markets; Earn loops "yield" markets (a yield-bearing dollar against USDG). */
export type MarketKind = "crypto" | "stock" | "yield";

/**
 * Descriptions for the known markets. `name` is the short brand name used in copy ("leverage on NVIDIA");
 * `fullName` the token's own name; `issuer` who issues a yield-bearing token ("from Spark"). A `retired` market takes no
 * new positions in the app (whether or not the account factory still lists it); open ones show and close as usual. An
 * `index` is a stock market on a fund (the market picker's Index filter); it trades in the same session.
 */
export const MARKET_META: Record<string, { name: string; fullName?: string; kind: MarketKind; issuer?: string; retired?: boolean; index?: boolean }> = {
  NVDA: { name: "NVIDIA", kind: "stock" },
  TSLA: { name: "Tesla", kind: "stock" },
  AAPL: { name: "Apple", kind: "stock" },
  AMZN: { name: "Amazon", kind: "stock" },
  META: { name: "Meta", fullName: "Meta Platforms", kind: "stock" },
  COIN: { name: "Coinbase", kind: "stock" },
  HOOD: { name: "Robinhood", fullName: "Robinhood Markets", kind: "stock" },
  MSTR: { name: "Strategy", kind: "stock" },
  cbBTC: { name: "Bitcoin", fullName: "Coinbase Wrapped BTC", kind: "crypto" },
  WETH: { name: "Ether", fullName: "Wrapped Ether", kind: "crypto" },
  // Base Sepolia: Base mainnet's Coinbase stock tokens and Centrifuge's S&P 500 fund (contracts/script/BaseMirror.sol).
  NVDAc: { name: "NVIDIA", fullName: "NVIDIA Corporation", kind: "stock" },
  SPCXc: { name: "SpaceX", fullName: "Space Exploration Technologies", kind: "stock" },
  AAPLc: { name: "Apple", kind: "stock" },
  METAc: { name: "Meta", fullName: "Meta Platforms", kind: "stock" },
  AMZNc: { name: "Amazon", kind: "stock" },
  TSLAc: { name: "Tesla", kind: "stock" },
  MSFTc: { name: "Microsoft", kind: "stock" },
  deSPXA: { name: "S&P 500", fullName: "S&P 500 DeFi (Centrifuge)", kind: "stock", issuer: "Centrifuge", index: true },
  spUSDG: { name: "Spark Savings USDG", kind: "yield", issuer: "Spark" },
  syrupUSDG: { name: "Syrup USDG", kind: "yield", issuer: "Maple", retired: true },
  ...(ENABLE_LAB && { LAB: { name: "Liquidation Lab", kind: "crypto" as const } }),
};
export const MARKET_ORDER = [
  "NVDA",
  "cbBTC",
  "spUSDG",
  "syrupUSDG",
  "TSLA",
  "WETH",
  "AAPL",
  "MSTR",
  "AMZN",
  "META",
  "COIN",
  "HOOD",
  "NVDAc",
  "SPCXc",
  "TSLAc",
  "AAPLc",
  "METAc",
  "AMZNc",
  "MSFTc",
  "deSPXA",
  ...(ENABLE_LAB ? ["LAB"] : []),
];

/** The loan tokens' names: USDG on Robinhood Chain, USDC on Base. */
export const loanName = (symbol: string) => (symbol === "USDC" ? "USD Coin" : symbol === "USDG" ? "Global Dollar" : symbol);

export const marketMeta = (symbol: string) => MARKET_META[symbol] ?? { name: symbol, kind: "crypto" as const };

/** Whether a market takes new positions: not retired here, nor delisted on the account factory (a loaded snapshot). */
export const isOpenForNew = (symbol: string, snap?: MarketSnapshot) => !marketMeta(symbol).retired && snap?.openCheck !== "unlisted";

/** Yield markets live on Earn; Trade lists the rest. Case-insensitive, so it works on raw `?m=` values. */
export const isYieldMarket = (symbol: string) =>
  Object.entries(MARKET_META).some(([s, meta]) => meta.kind === "yield" && s.toLowerCase() === symbol.toLowerCase());

/**
 * Anything that adds leverage refuses a swap that could cost more than 2% of the position's equity, sandwiches
 * included (the SDK tightens the swap's on-chain limit to fit). Exits stay uncapped: a position near liquidation has
 * little equity, and a cap could trap it.
 */
export const MAX_EQUITY_LOSS_BPS = 200;

/**
 * Options for every plan that adds leverage: the equity cap, and how old a price may be. Where the account factory has
 * a price guard (the snapshot's `openCheck`), it decides, exactly as the account will on-chain: each feed gets its own
 * heartbeat, and a stock's 100 hours cover a weekend on the last close (Morpho keeps lending and liquidating against
 * it too; the notice warns about the gap at the open). Without one, a stock may open on a price as old as the last
 * close, and a stale price at any other time means the feed is lagging, so adding leverage waits for it.
 */
export function increaseOptions(snap: MarketSnapshot, nowMs = Date.now()): { maxEquityLossBps: number; maxStalenessSeconds?: number } {
  if (snap.openCheck !== null) return { maxEquityLossBps: MAX_EQUITY_LOSS_BPS };
  const closedAt = marketMeta(snap.market.symbol).kind === "stock" ? lastUsEquityClose(nowMs) : null;
  if (closedAt === null) return { maxEquityLossBps: MAX_EQUITY_LOSS_BPS };
  return { maxEquityLossBps: MAX_EQUITY_LOSS_BPS, maxStalenessSeconds: Math.ceil((nowMs - closedAt) / 1000) + FEED_STALE_AFTER_S };
}

/** Price digits for a market: a dollar-pegged token needs four ($1.0145), everything else the usual cents. */
export const priceDigits = (symbol: string) => (marketMeta(symbol).kind === "yield" ? 4 : undefined);

const orderOf = (s: string) => {
  const i = MARKET_ORDER.indexOf(s);
  return i < 0 ? MARKET_ORDER.length : i;
};
export const sortMarkets = <T extends { symbol: string }>(ms: T[]) => [...ms].sort((a, b) => orderOf(a.symbol) - orderOf(b.symbol));

export type NetworkStatus =
  | { kind: "ok"; chainId: number; deployment: SkateDeployment }
  | { kind: "not-deployed"; chainId: number }
  | { kind: "unsupported"; chainId: number };

/**
 * The chain the app reads from and sends on: the network picked in the header (Robinhood Chain testnet or Base
 * Sepolia; the mainnet view reads through lib/mainnet.ts and keeps the testnet's here). A connected wallet on any other
 * chain is "unsupported" until it switches: the header offers that, and every transaction switches it first.
 */
export function useNetwork() {
  const { chainId: walletChainId, isConnected, address } = useAccount();
  const view = useViewNetwork();
  const chainId = viewChainId(view === "mainnet" ? "testnet" : view);
  const deployment = appDeployments[chainId];
  const status: NetworkStatus =
    isConnected && walletChainId !== undefined && walletChainId !== chainId
      ? { kind: "unsupported", chainId: walletChainId }
      : deployment
        ? { kind: "ok", chainId, deployment }
        : { kind: "not-deployed", chainId };
  return { status, chainId, deployment, isConnected, address, walletChainId };
}

export function useSkateClient(chainId: number) {
  return usePublicClient({ chainId }) as PublicClient | undefined;
}

export const skateKeys = {
  all: (chainId: number) => ["skate", chainId] as const,
  snapshots: (chainId: number) => ["skate", chainId, "snapshots"] as const,
  positions: (chainId: number, user?: string) => ["skate", chainId, "positions", user] as const,
  holder: (chainId: number, user?: string) => ["skate", chainId, "holder", user] as const,
  wallet: (chainId: number, symbol: string, user?: string) => ["skate", chainId, "wallet", symbol, user] as const,
  balances: (chainId: number, user?: string) => ["skate", chainId, "balances", user] as const,
};

/** Live snapshots of every market on the read chain, keyed by symbol. */
export function useSnapshots() {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: skateKeys.snapshots(chainId),
    enabled: !!deployment && !!client,
    refetchInterval: 15_000,
    queryFn: async () => {
      const snaps = await Promise.all(deployment!.markets.map((m) => readMarketSnapshot(client!, deployment!, m)));
      return Object.fromEntries(snaps.map((s) => [s.market.symbol, s])) as Record<string, MarketSnapshot>;
    },
  });
}

/** A market's next fee on the current account factory: `nextFeeBps` from `nextFeeFrom` (unix seconds; 0: none). */
export interface FeeSchedule {
  nextFeeBps: number;
  nextFeeFrom: number;
}

/** A market's scheduled fee on `factory` (marketConfig), or null when it can't be read. */
export async function readFeeSchedule(client: Pick<PublicClient, "readContract">, factory: Address, id: Hex): Promise<FeeSchedule | null> {
  try {
    const [, , nextFeeBps, nextFeeFrom] = await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: "marketConfig", args: [id] });
    return { nextFeeBps, nextFeeFrom };
  } catch {
    return null;
  }
}

/** The factory whose fee schedule a holder's trades follow: from v8 on a rise waits FEE_DELAY; before, it applied at once. */
const scheduleFactory = (ref: HolderRef): Address | null => (ref.factory && ref.version !== null && ref.version >= 8 ? ref.factory : null);

/**
 * The fee an exit planned at `now` is sized for. Exits carry no fee cap, so a scheduled rise that takes effect before
 * the plan's deadline may be the one it pays: plan with the higher fee. Planning high is safe (a lower fee leaves the
 * user a little more); planning low could leave a close short.
 */
export const exitFeeBps = (fee: number, s: FeeSchedule | null | undefined, now: bigint, windowS = DEFAULT_DEADLINE_SECONDS): number =>
  s && s.nextFeeFrom > 0 && s.nextFeeFrom <= Number(now) + windowS && s.nextFeeBps > fee ? s.nextFeeBps : fee;

/** `view`'s holder's scheduled fee on its own factory (null for the wallet and factories before v8). */
export function useHolderFeeSchedule(view: Pick<PositionView, "ref" | "market">) {
  const { chainId } = useNetwork();
  const client = useSkateClient(chainId);
  const factory = scheduleFactory(view.ref);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "feeSchedule", factory, view.market.id],
    enabled: !!client && !!factory,
    staleTime: 5 * 60_000,
    queryFn: () => readFeeSchedule(client!, factory!, view.market.id),
  });
}

/** The current factory's scheduled fee for every market, by symbol (marketConfig). Empty without accounts. */
export function useFeeSchedule() {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "feeSchedule"],
    enabled: !!deployment && !!client,
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<Record<string, FeeSchedule>> => {
      const f = deployment!.accounts?.factory;
      if (!f) return {};
      const rows = await Promise.all(
        deployment!.markets.map((m) =>
          client!
            .readContract({ address: f, abi: accountFactoryAbi, functionName: "marketConfig", args: [m.id] })
            .then(([, , nextFeeBps, nextFeeFrom]) => [m.symbol, { nextFeeBps, nextFeeFrom }] as const)
            .catch(() => null),
        ),
      );
      return Object.fromEntries(rows.filter((r) => r !== null));
    },
  });
}

/**
 * Where the connected wallet's new positions live: its skate9 account (deployed or not yet), or the wallet itself on
 * deployments without accounts. Under skateKeys.all, so a first trade's deployment shows up after it lands.
 */
export function useHolder() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery<Holder>({
    queryKey: skateKeys.holder(chainId, address),
    enabled: !!deployment && !!client && !!address,
    staleTime: 60_000,
    queryFn: () => readHolder(client!, deployment!, address as Address),
  });
}

export interface PositionView {
  market: SkateMarket;
  snap: MarketSnapshot;
  position: UserPosition;
  /** Who holds it on Morpho, ready for the transaction builders (an account carries its version). */
  holder: Holder;
  /**
   * Which of the wallet's holders: its current skate9 account (where new money goes), its account on the previous
   * version (to be moved), one on an older version, or the wallet itself (positions from before accounts, or anything
   * someone supplied to it).
   */
  role: HolderRole;
  /** The holder's address, account version (null for the wallet) and factory. */
  ref: HolderRef;
  /**
   * skate9's fee on this holder's trades here, in bps, from its own factory: 0 for the wallet. Null for accounts before
   * v7, which charged a share of interest instead of a fee per trade.
   */
  tradeFeeBps: number | null;
  /** One per market and holder, and the Portfolio's `?m` link: the market's symbol for the current holder. */
  key: string;
  /** A trim contract the account still authorizes besides the one it answers to (TrimState.held; withOwnTrims). */
  heldTrims?: TrimParams;
}

/** One market's views: the current holder's, always, and every other holder with something there. */
export interface MarketViews {
  market: SkateMarket;
  snap: MarketSnapshot;
  /** Where new money goes: the current account (the wallet without accounts), even when empty. */
  current: PositionView;
  /** Every other holder with collateral or debt here: each gets its own row, with Move and Close. */
  others: PositionView[];
  /** Holders whose reads failed: what they hold here is unknown. */
  unreadable: HolderRef[];
}

/** A non-current holder's part of the key: its role, or its version for an older account. */
const keyPart = (r: HolderRef) => (r.role === "older" ? `v${r.version}` : r.role);

/** readHoldings' answer as views, keyed per holder. */
export function toViews(hs: readonly MarketHoldings[]): MarketViews[] {
  return hs.map(({ market, snap, current, others, unreadable }) => {
    const view = (h: Holding, isCurrent: boolean): PositionView => ({
      market,
      snap,
      position: h.position,
      holder: h.holder,
      role: h.ref.role,
      ref: h.ref,
      tradeFeeBps: h.tradeFeeBps,
      key: isCurrent ? market.symbol : `${market.symbol}:${keyPart(h.ref)}`,
    });
    return { market, snap, current: view(current, true), others: others.map((h) => view(h, false)), unreadable };
  });
}

/** Every view with collateral or debt, the current holder's first in each market. */
export const openViews = (ms: readonly MarketViews[]): PositionView[] =>
  ms.flatMap((m) => [m.current, ...m.others]).filter((v) => hasPosition(v.position));

/** Where a holder is, in words: "your wallet", "your old skate9 account". */
export const placeOf = (role: HolderRole) =>
  role === "wallet"
    ? "your wallet"
    : role === "previous"
      ? "your old skate9 account"
      : role === "older"
        ? "an older skate9 account"
        : "your skate9 account";

/** Only the current holder takes new money: the others are moved first (or closed where they are). */
export const canAdd = (v: Pick<PositionView, "key" | "market">) => v.key === v.market.symbol;

/**
 * Whether the app can reduce, close or repay a view's position: the wallet's (through the bundles), the current
 * account's, and any account from v7 on that was deployed. An account before v7 has no ABI here, and one that was never
 * deployed holds only what someone supplied to its address (the builders refuse it): those get no actions.
 */
export function exitsHere(v: Pick<PositionView, "holder" | "key" | "market" | "ref">): boolean {
  if (v.holder.kind === "wallet" || canAdd(v)) return true;
  return v.holder.deployed && v.ref.version !== null && v.ref.version >= 7;
}

/** Planner options for a view's holder: its fee, and the account version that rounds it. */
export const feeOptions = (v: Pick<PositionView, "tradeFeeBps" | "ref">, tradeFeeBps = v.tradeFeeBps ?? 0) => ({
  tradeFeeBps,
  ...(v.ref.version !== null && { accountVersion: v.ref.version }),
});

const healthOf = (v: PositionView) => positionMetrics(v.market, v.position, v.snap.oraclePrice).healthFactor;

/**
 * One view per market for the liquidation watcher: the holder closest to liquidation (the current one when none owes
 * anything), so a position in the wallet or an older account alerts as the account's would. A market with a holder
 * that couldn't be read is left out, so its alert state stays as it was.
 */
export function watchViews(ms: readonly MarketViews[]): PositionView[] {
  const out: PositionView[] = [];
  for (const m of ms) {
    if (m.unreadable.length) continue;
    const owing = [m.current, ...m.others].filter((v) => v.position.debt > 0n);
    out.push(owing.length ? owing.reduce((a, b) => (healthOf(b) < healthOf(a) ? b : a)) : m.current);
  }
  return out;
}

/**
 * The positions query's placeholder: the last answer while a new one loads, but only for the same wallet on the same
 * chain. After a wallet switch the last views (and the holders a trade would go to) are the old wallet's, so nothing
 * shows until the new ones load.
 */
export const keepForSameWallet =
  (chainId: number, address: string | undefined) =>
  <T>(prev: T | undefined, prevQuery: Query<T, Error, T, readonly unknown[]> | undefined): T | undefined => {
    const [, chain, , user] = prevQuery?.queryKey ?? [];
    const same = chain === chainId && typeof user === "string" && !!address && user.toLowerCase() === address.toLowerCase();
    return same ? prev : undefined;
  };

/**
 * Whether `holder` is where new money goes on `d`: the current version's account (deployed or not), or the wallet on a
 * deployment without accounts. A wallet or an older account that holds something (anyone can put dust there) never is.
 */
export function isCurrentHolder(d: SkateDeployment, holder: Holder): boolean {
  if (!d.accounts) return holder.kind === "wallet";
  return holder.kind === "account" && !holder.previous && (holder.version ?? d.accounts.version) === d.accounts.version;
}

/** Whether `holder` is one of `wallet`'s: its account on any version, or the wallet itself. */
export const belongsTo = (d: SkateDeployment, wallet: Address, holder: Holder) =>
  holdersOf(d, wallet).some((r) => r.address.toLowerCase() === holder.address.toLowerCase());

/**
 * skate9's fee on a trade for the holder new money goes to, in bps: the current account version charges the market's
 * fee; the wallet (on a deployment without accounts) charges none. No holder yet (not connected) counts as the account
 * a first trade would open.
 */
export const tradeFeeBpsFor = (snap: Pick<MarketSnapshot, "tradeFeeBps">, holder: Holder | undefined): number =>
  holder?.kind === "wallet" || (holder?.kind === "account" && holder.previous) ? 0 : snap.tradeFeeBps;

/**
 * The fee `view`'s holder pays now, read fresh before a build: the current account's from the fresh snapshot, an
 * older account's from its own factory (0 for accounts before v7, which charged a share of interest instead), and 0
 * for the wallet. For an `exit`, a rise its factory has scheduled before the plan's deadline counts (exitFeeBps).
 */
export async function freshFeeBps(
  client: Pick<PublicClient, "readContract">,
  view: Pick<PositionView, "ref" | "key" | "market">,
  fresh: Pick<MarketSnapshot, "tradeFeeBps" | "timestamp">,
  o: { exit?: boolean } = {},
): Promise<number> {
  const factory = o.exit ? scheduleFactory(view.ref) : null;
  const [fee, schedule] = await Promise.all([feeNow(client, view, fresh), factory ? readFeeSchedule(client, factory, view.market.id) : null]);
  return exitFeeBps(fee, schedule, fresh.timestamp);
}

async function feeNow(
  client: Pick<PublicClient, "readContract">,
  view: Pick<PositionView, "ref" | "key" | "market">,
  fresh: Pick<MarketSnapshot, "tradeFeeBps">,
): Promise<number> {
  if (view.ref.role === "wallet") return 0;
  if (canAdd(view)) return fresh.tradeFeeBps;
  if (!view.ref.factory || view.ref.version === null || view.ref.version < 7) return 0;
  const bps = await client.readContract({ address: view.ref.factory, abi: accountFactoryAbi, functionName: "feeBps", args: [view.market.id] });
  return Number(bps);
}

/**
 * The connected wallet's positions in every market: the current account's view of each market (empty or not), plus a
 * view for every other holder with something there. One multicall per refresh.
 */
export function useHoldings<T = MarketViews[]>(select?: (ms: MarketViews[]) => T) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const snaps = useSnapshots();
  return useQuery({
    queryKey: [...skateKeys.positions(chainId, address), snaps.dataUpdatedAt],
    enabled: !!deployment && !!client && !!address && !!snaps.data,
    placeholderData: keepForSameWallet(chainId, address),
    select,
    queryFn: async (): Promise<MarketViews[]> => {
      const list = deployment!.markets.map((m) => snaps.data![m.symbol]).filter((s): s is MarketSnapshot => !!s);
      return toViews(await readHoldings(client!, deployment!, address as Address, list));
    },
  });
}

/** Morpho permissions the wallet and its old accounts may have left on. */
export interface PermissionState {
  /**
   * The wallet's skate9 accounts it has authorized on Morpho: a move's permission whose revoke never landed (a move
   * that failed after someone applied its signature), or one granted by hand.
   */
  walletTo: Address[];
  /** Morpho's GeneralAdapter1 may act for the wallet: the older bundles' authorization, which lasts until revoked. */
  adapter: boolean;
  /** An old account's permission for its successor to take its positions over, still on. */
  successors: { from: Address; to: Address }[];
}

export type PermissionOffer = { kind: "account"; account: Address } | { kind: "adapter" } | { kind: "successor"; from: Address; to: Address };

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/**
 * Permissions to offer turning off: a wallet permission an account kept; Morpho's adapter, once the wallet holds no
 * position the older bundles still manage; and an old account's successor permission, once its last market has moved
 * (not before: each later move needs it). Nothing while any holder couldn't be read.
 */
export function permissionOffers(s: PermissionState, views: readonly MarketViews[], d: SkateDeployment): PermissionOffer[] {
  if (views.some((m) => m.unreadable.length)) return [];
  const held = new Set(openViews(views).map((v) => v.holder.address.toLowerCase()));
  const walletHolds = openViews(views).some((v) => v.holder.kind === "wallet");
  return [
    ...s.walletTo.map((account): PermissionOffer => ({ kind: "account", account })),
    ...(s.adapter && d.accounts && !walletHolds ? [{ kind: "adapter" } as const] : []),
    ...s.successors.filter((g) => !held.has(g.from.toLowerCase())).map((g): PermissionOffer => ({ kind: "successor", ...g })),
  ];
}

/** What permissionOffers needs: one read per grant, and each old account's successor. A failed read counts as off. */
export async function readPermissions(client: PublicClient, d: SkateDeployment, wallet: Address): Promise<PermissionState> {
  const accounts = holdersOf(d, wallet).filter((r) => r.role !== "wallet");
  const old = accounts.filter((r) => r.role !== "current");
  const allowed = (authorizer: Address, authorized: Address) =>
    client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "isAuthorized", args: [authorizer, authorized] }).catch(() => false);
  const [walletTo, adapter, next] = await Promise.all([
    Promise.all(accounts.map((r) => allowed(wallet, r.address))),
    allowed(wallet, d.generalAdapter1),
    // successor() has one selector on every version that has it; one that was never deployed answers nothing.
    Promise.all(old.map((r) => client.readContract({ address: r.address, abi: accountAbi, functionName: "successor" }).catch(() => ZERO_ADDRESS))),
  ]);
  const grants = await Promise.all(
    old.map(async (r, i) => {
      const to = next[i]!;
      return to.toLowerCase() !== ZERO_ADDRESS && (await allowed(r.address, to)) ? { from: r.address, to } : null;
    }),
  );
  return {
    walletTo: accounts.filter((_, i) => walletTo[i]).map((r) => r.address),
    adapter,
    successors: grants.filter((g) => g !== null),
  };
}

/** The wallet's permissions left on (readPermissions), refreshed after every Skate transaction. */
export function usePermissions() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "permissions", address],
    enabled: !!deployment && !!client && !!address,
    staleTime: 60_000,
    queryFn: () => readPermissions(client!, deployment!, address as Address),
  });
}

/**
 * The loan token Morpho holds idle across every market: what a move's flash loan can borrow for a moment. Refreshed
 * with the other Skate reads.
 */
export function useMorphoIdle() {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "morphoIdle"],
    enabled: !!deployment && !!client,
    staleTime: 15_000,
    queryFn: () => client!.readContract({ address: deployment!.usdg, abi: tokenAbi, functionName: "balanceOf", args: [deployment!.morpho] }),
  });
}

/** An account's trims on one market: the contract it authorized (trimmer), and whether its owner switched them off. */
export interface TrimState {
  trimmer: Address | null;
  off: boolean;
  /**
   * For an account on an older factory: the trim contract that factory names for the market (null: none), when it
   * isn't the deployment's pinned one. The account's trims sync to it, and its trim line is that contract's.
   */
  own?: TrimParams | null;
  /**
   * The contract the account authorized, when it isn't the one its position answers to: its factory listed another,
   * or none, since the account last synced. Repaying and withdrawing don't sync, so it can still trim at its own line
   * until someone calls syncTrims.
   */
  held?: TrimParams;
}

/** The trim contract an account's position answers to: its own factory's (TrimState.own), else the snapshot's. */
export const trimsOf = (s: TrimState | undefined, snap: Pick<MarketSnapshot, "trims">): TrimParams | null =>
  s?.own !== undefined ? s.own : snap.trims;

/**
 * Whether trims act on an account's position now: it authorized the market's trim contract (its own factory's, for
 * an older account) and its owner hasn't switched them off. A trim contract the factory replaced (or one never synced)
 * doesn't count.
 */
export const trimsOn = (s: TrimState | undefined, snap: Pick<MarketSnapshot, "trims">): boolean => {
  const t = trimsOf(s, snap);
  return !!s && !s.off && !!t && !!s.trimmer && s.trimmer.toLowerCase() === t.address.toLowerCase();
};

/**
 * `view` with the trims its holder answers to, so where trims start shows that contract's line, and the contract it
 * still authorizes besides (TrimState.held), which a no-sale withdrawal stays under too.
 */
export const withOwnTrims = <V extends { snap: MarketSnapshot }>(view: V, s: TrimState | undefined): V & { heldTrims?: TrimParams } => {
  const v = s?.held ? { ...view, heldTrims: s.held } : view;
  return s?.own === undefined ? v : { ...v, snap: { ...v.snap, trims: s.own } };
};

/**
 * A fresh snapshot for a build on `view`: with the trim contract withOwnTrims gave the view when it's an older
 * factory's own (its parameters never change), else as read.
 */
export function keepOwnTrims(fresh: MarketSnapshot, view: { snap: MarketSnapshot; market: SkateMarket }): MarketSnapshot {
  const t = view.snap.trims;
  if (!t || t.address.toLowerCase() === view.market.preLiquidation?.toLowerCase()) return fresh;
  return { ...fresh, trims: t, trimsUnknown: false };
}

/** The factory an account's trims sync to, when it isn't the current one: an older account's own. */
export const trimsFactory = (v: Pick<PositionView, "role" | "ref">): Address | undefined =>
  v.role === "current" ? undefined : (v.ref.factory ?? undefined);

/**
 * `account`'s TrimState on `market` (trimmer and trimsOff share a selector on every version from v7, as does the
 * factory's trimmerFor). With `factory` (an older account's own), also the trim contract that factory names.
 */
export async function readTrimState(
  client: Pick<PublicClient, "readContract">,
  account: Address,
  market: SkateMarket,
  factory?: Address,
): Promise<TrimState> {
  const [trimmer, off, named] = await Promise.all([
    client.readContract({ address: account, abi: accountAbi, functionName: "trimmer", args: [market.id] }),
    client.readContract({ address: account, abi: accountAbi, functionName: "trimsOff", args: [market.id] }),
    factory ? client.readContract({ address: factory, abi: accountFactoryAbi, functionName: "trimmerFor", args: [market.params] }) : undefined,
  ]);
  const params = async (address: Address): Promise<TrimParams> => {
    const p = await client.readContract({ address, abi: preLiquidationAbi, functionName: "preLiquidationParams" });
    return { address, preLltv: p.preLltv, preLCF1: p.preLCF1, preLCF2: p.preLCF2, preLIF1: p.preLIF1, preLIF2: p.preLIF2 };
  };
  const s: TrimState = { trimmer: trimmer.toLowerCase() === ZERO_ADDRESS ? null : trimmer, off };
  // The account's record is what it authorized on Morpho (only its own sync changes either), so no isAuthorized read.
  const answers = (named ?? market.preLiquidation ?? ZERO_ADDRESS).toLowerCase();
  const pinned = named === undefined || named.toLowerCase() === market.preLiquidation?.toLowerCase();
  const [held, own] = await Promise.all([
    s.trimmer && s.trimmer.toLowerCase() !== answers ? params(s.trimmer) : undefined,
    pinned ? undefined : named.toLowerCase() === ZERO_ADDRESS ? null : params(named),
  ]);
  return { ...s, ...(own !== undefined && { own }), ...(held && { held }) };
}

/** `account`'s TrimState on `market`; with `factory`, through that older factory's trim contract (readTrimState). */
export function useTrimState(account: Address | undefined, market: SkateMarket, enabled = true, factory?: Address) {
  const { chainId } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "trims", account, market.id, factory],
    enabled: enabled && !!client && !!account,
    staleTime: 30_000,
    queryFn: () => readTrimState(client!, account!, market, factory),
  });
}

/** The keeper's sequencer state, from its status endpoint (null when it doesn't report one, or can't be reached). */
function useSequencer() {
  return useQuery({
    queryKey: ["keeper-sequencer", FUNDING_API_URL],
    enabled: !FUNDING_FIXTURE,
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const res = await fetch(`${FUNDING_API_URL}/v1/keeper/status`, { signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return readSequencer(await res.json());
    },
  });
}

/** Whether the current factory holds session markets' keeper fills now (v9's sessionClosed); null before v9. */
function useSessionClosed() {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const v9 = (deployment?.accounts?.version ?? 0) >= 9;
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "sessionClosed"],
    enabled: v9 && !!client,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    queryFn: () => client!.readContract({ address: deployment!.accounts!.factory, abi: accountFactoryAbi, functionName: "sessionClosed" }),
  });
}

/**
 * Where the factory's holiday calendar runs out (v10 on; 0 when none is set): from then no keeper fill lands on a
 * session market, so the app stops offering chunks there (calendarRanOut). A failed read counts as run out, so a stock
 * market doesn't take an order whose fills may never land; null until it's read (chunksHeld holds chunks then too);
 * "none" before v10, whose factories have no calendar end.
 */
function useCalendarEnd(): CalendarEnd {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const v10 = (deployment?.accounts?.version ?? 0) >= 10;
  const q = useQuery({
    queryKey: [...skateKeys.all(chainId), "calendarEnd"],
    enabled: v10 && !!client,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    queryFn: () => client!.readContract({ address: deployment!.accounts!.factory, abi: accountFactoryAbi, functionName: "calendarEnd" }),
  });
  if (!v10 && deployment) return "none";
  return q.data ?? (q.isError ? 0n : null);
}

/**
 * What holds keeper fills: the sequencer as the keeper sees it, v9's exchange session, and where v10's holiday
 * calendar runs out (each null when unknown).
 */
export function useKeeperState() {
  const sequencer = useSequencer();
  const session = useSessionClosed();
  const calendarEnd = useCalendarEnd();
  return { sequencer: sequencer.data ?? null, sessionClosed: session.data ?? null, calendarEnd };
}

/**
 * Why chunk fills on `snap`'s market wait right now (fillPause), and a word for opens while the chain lags (chainLag).
 * Both null when nothing holds them.
 */
export function useKeeperGate(snap: Pick<MarketSnapshot, "guard"> | undefined) {
  const { sequencer, sessionClosed, calendarEnd } = useKeeperState();
  const now = useNow(60_000);
  const held = chunksHeld({ session: !!snap?.guard?.session, calendarEnd, now: now / 1000 });
  return {
    fills: fillPause({ session: !!snap?.guard?.session, sessionClosed, sequencer }),
    opens: chainLag(sequencer),
    /** No chunk orders on this market now: its calendar has run out, or hasn't been read yet (chunksHeld). */
    chunksHeld: held !== null,
    /** The calendar has run out, which the form explains (CHUNKS_PAUSED). */
    chunksPaused: held === "calendar",
  };
}

/** Every non-empty position, one per holder: Portfolio's rows. */
export const usePositionRows = () => useHoldings(openViews);

/** One view per market, the holder closest to liquidation: the liquidation watcher's. */
export const usePositions = () => useHoldings(watchViews);

/** One market's views: the current holder's (where a trade goes) and the other holders there. */
export function useMarketViews(symbol: string) {
  const select = useCallback((ms: MarketViews[]) => ms.find((m) => m.market.symbol === symbol) ?? null, [symbol]);
  return useHoldings(select);
}


/** Balances, and allowances to whoever pulls the tokens: the account, or GeneralAdapter1 for a wallet-held position. */
export function useWalletState(market: SkateMarket | undefined, holder?: Holder) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const primary = useHolder();
  const h = holder ?? primary.data;
  const spender = h?.kind === "account" ? h.address : deployment?.generalAdapter1;
  return useQuery<WalletState>({
    queryKey: [...skateKeys.wallet(chainId, market?.symbol ?? "", address), spender],
    enabled: !!deployment && !!client && !!address && !!market && !!spender,
    refetchInterval: 20_000,
    queryFn: () => readWallet(client!, deployment!, market!, address as Address, spender),
  });
}

/** ETH + every Skate token balance for the faucet page. */
export function useBalances() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: skateKeys.balances(chainId, address),
    enabled: !!deployment && !!client && !!address,
    refetchInterval: 20_000,
    queryFn: async () => {
      const tokens = [deployment!.usdg, ...deployment!.markets.map((m) => m.collateral.address)];
      const [eth, ...bals] = await Promise.all([
        client!.getBalance({ address: address as Address }),
        ...tokens.map((t) =>
          client!.readContract({ address: t, abi: tokenAbi, functionName: "balanceOf", args: [address as Address] }),
        ),
      ]);
      return { eth, tokens: Object.fromEntries(tokens.map((t, i) => [t.toLowerCase(), bals[i]!])) as Record<string, bigint> };
    },
  });
}

export function useQuoter() {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  return useMemo(() => (client && deployment ? marketQuoter(client, deployment) : undefined), [client, deployment]);
}

/** Invalidate every Skate read on the current chain (after a transaction lands). */
export function useRefreshSkate() {
  const qc = useQueryClient();
  const { chainId } = useNetwork();
  return useCallback(() => qc.invalidateQueries({ queryKey: skateKeys.all(chainId) }), [qc, chainId]);
}

export const hasPosition = (p: UserPosition) => p.collateral > 0n || p.borrowShares > 0n;
