import {
  accountAbi,
  accountFactoryAbi,
  DEFAULT_DEADLINE_SECONDS,
  deployments,
  FEED_STALE_AFTER_S,
  holdersOf,
  isPriced,
  marketKey,
  marketLabel,
  positionMetrics,
  readHolder,
  readHoldings,
  readMarketSnapshot,
  readWallet,
  marketQuoter,
  morphoAbi,
  preLiquidationAbi,
  tokenAbi,
  type AnyMarketSnapshot,
  type Holder,
  type HolderRef,
  type HolderRole,
  type Holding,
  type MarketHoldings,
  type MarketSnapshot,
  type MarketSnapshotBase,
  type SkateDeployment,
  type SkateMarket,
  type TrimParams,
  type UnpricedMarketSnapshot,
  type UserPosition,
  type WalletState,
} from "@skate/sdk";
import { useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import {
  AbiDecodingZeroDataError,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  isHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { ENABLE_LAB, FUNDING_API_URL, FUNDING_FIXTURE } from "./env";
import {
  chainLag,
  chunksHeld,
  fillPause,
  fillsResumeIn,
  lastUsEquityClose,
  readSequencer,
  useNowMs,
  type CalendarEnd,
  type Closure,
  type SequencerState,
} from "./hours";
import { withLab } from "./lab";
import { useViewNetwork, type ViewNetwork } from "./network";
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
  // Each loops against USDG on Earn. Whether one takes new loops is the account factory's listing (isOpenForNew).
  syrupUSDG: { name: "Syrup USDG", kind: "yield", issuer: "Maple" },
  mGLO: { name: "Midas Fasanara Global Open", kind: "yield", issuer: "Midas" },
  sUSDe: { name: "Ethena Staked USDe", kind: "yield", issuer: "Ethena" },
  ...(ENABLE_LAB && { LAB: { name: "Liquidation Lab", kind: "crypto" as const } }),
};
export const MARKET_ORDER = [
  "NVDA",
  "cbBTC",
  "spUSDG",
  "syrupUSDG",
  "mGLO",
  "sUSDe",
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

/** A market key's name for display (marketLabel: "NVDA Galaxy"), or the key itself when `d` doesn't list it. */
export const keyLabel = (d: Pick<SkateDeployment, "markets"> | undefined, key: string): string => {
  const m = d?.markets.find((x) => marketKey(x) === key);
  return m ? marketLabel(m) : key;
};

/**
 * Markets closed to new positions, by chain and market key. Each is delisted on the account factory too (a snapshot's
 * openCheck); listing them here keeps them out of Trade before a snapshot loads. Robinhood testnet's NVDA market is
 * Galaxy's, as on mainnet: its 77% market and Thesis's closed on 2026-12-04. Open positions stay in Portfolio.
 */
const CLOSED_KEYS: Record<number, readonly string[]> = { 46630: ["NVDA", "NVDA-thesis"] };

/** A deployment's markets that take new positions (CLOSED_KEYS left out). */
export const openMarkets = <M extends Pick<SkateMarket, "key" | "symbol">>(d: { chainId: number; markets: readonly M[] }): M[] =>
  d.markets.filter((x) => !CLOSED_KEYS[d.chainId]?.includes(marketKey(x)));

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
 * close, a holiday in the factory's `closures` included (2026-10-29 final D-18), and a stale price at any other time
 * means the feed is lagging, so adding leverage waits for it.
 */
export function increaseOptions(
  snap: MarketSnapshot,
  closures: readonly Closure[] = [],
  nowMs = Date.now(),
): { maxEquityLossBps: number; maxStalenessSeconds?: number } {
  if (snap.openCheck !== null) return { maxEquityLossBps: MAX_EQUITY_LOSS_BPS };
  const closedAt = marketMeta(snap.market.symbol).kind === "stock" ? lastUsEquityClose(nowMs, closures) : null;
  if (closedAt === null) return { maxEquityLossBps: MAX_EQUITY_LOSS_BPS };
  // The market's own chain's allowance (D-06): 6 hours on Base, 26 on Robinhood Chain (a snapshot made by hand).
  const allowance = snap.feedStaleAfterS ?? FEED_STALE_AFTER_S;
  return { maxEquityLossBps: MAX_EQUITY_LOSS_BPS, maxStalenessSeconds: Math.ceil((nowMs - closedAt) / 1000) + allowance };
}

/** Price digits for a market: a dollar-pegged token needs four ($1.0145), everything else the usual cents. */
export const priceDigits = (symbol: string) => (marketMeta(symbol).kind === "yield" ? 4 : undefined);

const orderOf = (s: string) => {
  const i = MARKET_ORDER.indexOf(s);
  return i < 0 ? MARKET_ORDER.length : i;
};
export const sortMarkets = <T extends { symbol: string }>(ms: T[]) => [...ms].sort((a, b) => orderOf(a.symbol) - orderOf(b.symbol));

/**
 * The market a `?m=` value names (case-insensitive): by key (marketKey), else the first on that collateral symbol (an
 * old link), else the first market.
 */
export function pickMarket<M extends Pick<SkateMarket, "key" | "symbol">>(markets: readonly M[], wanted: string | undefined): M | undefined {
  const w = wanted?.toLowerCase();
  const hit = w ? (markets.find((x) => marketKey(x).toLowerCase() === w) ?? markets.find((x) => x.symbol.toLowerCase() === w)) : undefined;
  return hit ?? markets[0];
}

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

/** The chain and deployment a view reads, outside React: what useNetwork answers before a wallet is known. */
export function viewDeployment(view: ViewNetwork): { chainId: number; deployment: SkateDeployment | undefined } {
  const chainId = viewChainId(view === "mainnet" ? "testnet" : view);
  return { chainId, deployment: appDeployments[chainId] };
}

export function useSkateClient(chainId: number) {
  return usePublicClient({ chainId }) as PublicClient | undefined;
}

export const skateKeys = {
  all: (chainId: number) => ["skate", chainId] as const,
  snapshots: (chainId: number) => ["skate", chainId, "snapshots"] as const,
  positions: (chainId: number, user?: string) => ["skate", chainId, "positions", user] as const,
  holder: (chainId: number, user?: string) => ["skate", chainId, "holder", user] as const,
  wallet: (chainId: number, key: string, user?: string) => ["skate", chainId, "wallet", key, user] as const,
  balances: (chainId: number, user?: string) => ["skate", chainId, "balances", user] as const,
};

/**
 * Every market's latest snapshot, by market key (marketKey: the symbol, or e.g. "NVDA-galaxy" where several curators'
 * markets share a collateral), read one market at a time (2026-10-29 final F-01).
 */
export interface MarketReads {
  /** Markets with a price: what planning and the rest of the app take. */
  priced: Record<string, MarketSnapshot>;
  /** Markets whose oracle or feed can't price them: their positions can still close (repay, or sell it all). */
  unpriced: Record<string, UnpricedMarketSnapshot>;
  /** Markets whose last read failed. One read before keeps its last snapshot meanwhile, as a failed refetch would. */
  failed: string[];
}

/**
 * Read every market's snapshot on its own, so one market's failure is that market's alone: a market whose oracle or
 * feed can't price it comes back unpriced (the SDK says so rather than throw), and one whose read failed is listed in
 * `failed`, with its last snapshot from `prev` kept. Only when no market could be read at all (the network) does it
 * throw, and the query keeps its last answer as before.
 */
export async function readMarkets(client: PublicClient, d: SkateDeployment, prev?: MarketReads): Promise<MarketReads> {
  const settled = await Promise.allSettled(d.markets.map((m) => readMarketSnapshot(client, d, m)));
  const out: MarketReads = { priced: {}, unpriced: {}, failed: [] };
  settled.forEach((r, i) => {
    const key = marketKey(d.markets[i]!);
    if (r.status === "fulfilled") {
      if (isPriced(r.value)) out.priced[key] = r.value;
      else out.unpriced[key] = r.value;
      return;
    }
    out.failed.push(key);
    const last = prev?.priced[key] ?? prev?.unpriced[key];
    if (last && isPriced(last)) out.priced[key] = last;
    else if (last) out.unpriced[key] = last;
  });
  const first = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (first && out.failed.length === d.markets.length) throw first.reason;
  return out;
}

const selectPriced = (r: MarketReads) => r.priced;

/** Every market's latest read on the read chain (readMarkets): priced, unpriced and failed, by market key. */
export function useMarketReads<T = MarketReads>(select?: (r: MarketReads) => T) {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const qc = useQueryClient();
  return useQuery({
    queryKey: skateKeys.snapshots(chainId),
    enabled: !!deployment && !!client,
    refetchInterval: 15_000,
    queryFn: () => readMarkets(client!, deployment!, qc.getQueryData<MarketReads>(skateKeys.snapshots(chainId))),
    select,
  });
}

/** Live snapshots of the markets on the read chain that have a price, keyed by market key. */
export function useSnapshots() {
  return useMarketReads(selectPriced);
}

/**
 * What the app says about one market's read, or null when it read with a price: no price right now (its positions
 * close from Portfolio), or a read that failed (what's shown meanwhile is from the last one).
 */
export function marketReadNotice(market: Pick<SkateMarket, "key" | "symbol" | "curator">, r: MarketReads | undefined): { lead: string; body?: string } | null {
  if (!r) return null;
  const key = marketKey(market);
  if (r.unpriced[key]) return { lead: `No ${market.symbol} price right now`, body: "Opening waits for it. Positions here can close from Portfolio." };
  if (r.failed.includes(key)) return { lead: `Couldn't read ${marketLabel(market)}. Retrying.` };
  return null;
}

/** A market's next fee on the current account factory: `nextFeeBps` from `nextFeeFrom` (unix seconds; 0: none). */
export interface FeeSchedule {
  nextFeeBps: number;
  nextFeeFrom: number;
}

/**
 * A market's scheduled fee on `factory` (marketConfig). It throws when it can't be read: what the fee will be is then
 * unknown, never "no change" (2026-10-29 final F-10).
 */
export async function readFeeSchedule(client: Pick<PublicClient, "readContract">, factory: Address, id: Hex): Promise<FeeSchedule> {
  const [, , nextFeeBps, nextFeeFrom] = await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: "marketConfig", args: [id] });
  return { nextFeeBps, nextFeeFrom };
}

/**
 * The current factory's schedule as a snapshot carries it (read at its block): null when it couldn't be read,
 * undefined on a snapshot that doesn't carry one (made by hand).
 */
export function snapFeeSchedule(s: Pick<MarketSnapshotBase, "nextFeeBps" | "nextFeeFrom">): FeeSchedule | null | undefined {
  if (s.nextFeeBps === undefined || s.nextFeeFrom === undefined) return undefined;
  if (s.nextFeeBps === null || s.nextFeeFrom === null) return null;
  return { nextFeeBps: s.nextFeeBps, nextFeeFrom: s.nextFeeFrom };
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
  /** One per market and holder, and the Portfolio's `?m` link: the market's key (marketKey) for the current holder. */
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

/**
 * One holder's view of a market, keyed: the market's key for the current holder (its symbol, or e.g. `NVDA-galaxy`),
 * `NVDA:wallet`, `NVDA-galaxy:wallet` and so on for others.
 */
const viewOf = <S>(market: SkateMarket, snap: S, h: Holding, isCurrent: boolean) => ({
  market,
  snap,
  position: h.position,
  holder: h.holder,
  role: h.ref.role,
  ref: h.ref,
  tradeFeeBps: h.tradeFeeBps,
  key: isCurrent ? marketKey(market) : `${marketKey(market)}:${keyPart(h.ref)}`,
});

/** readHoldings' answer on priced markets as views, keyed per holder. */
export function toViews(hs: readonly MarketHoldings<MarketSnapshot>[]): MarketViews[] {
  return hs.map(({ market, snap, current, others, unreadable }) => ({
    market,
    snap,
    current: viewOf(market, snap, current, true),
    others: others.map((h) => viewOf(market, snap, h, false)),
    unreadable,
  }));
}

/**
 * A position on a market whose oracle or feed can't price it (2026-10-29 final F-01): who holds it and what, with no
 * value. It closes only the two ways that need no price: repaying from the wallet, or selling all of it.
 */
export type UnpricedView = Omit<PositionView, "snap" | "heldTrims"> & { snap: UnpricedMarketSnapshot };

/** A wallet's holdings, split by whether the market has a price. */
export interface Holdings {
  /** Markets with a price: what Portfolio's rows, Trade and the liquidation watcher show. */
  views: MarketViews[];
  /** Positions with collateral or debt on markets with no price, the current holder's first in each market. */
  unpriced: UnpricedView[];
  /** Markets with no price where a holder couldn't be read: what it holds there is unknown. */
  unpricedUnread: string[];
  /**
   * Markets with no snapshot at all (their first read failed), so no holder's position there was read: what anyone
   * holds there is unknown, never "nothing" (2026-10-29 final R-1).
   */
  unreadMarkets: string[];
}

/**
 * readHoldings' answer split by each market's snapshot: a market read without a price goes to `unpriced`, with that
 * snapshot, and never into the priced views, whose value, health and alerts all need a price.
 */
export function splitHoldings(hs: readonly MarketHoldings[], unreadMarkets: string[] = []): Holdings {
  const priced: MarketHoldings<MarketSnapshot>[] = [];
  const out: Holdings = { views: [], unpriced: [], unpricedUnread: [], unreadMarkets };
  for (const h of hs) {
    const snap = h.snap;
    if (isPriced(snap)) {
      priced.push({ ...h, snap });
      continue;
    }
    const views = [viewOf(h.market, snap, h.current, true), ...h.others.map((o) => viewOf(h.market, snap, o, false))];
    out.unpriced.push(...views.filter((v) => hasPosition(v.position)));
    if (h.unreadable.length) out.unpricedUnread.push(marketKey(h.market));
  }
  out.views = toViews(priced);
  return out;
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
export const canAdd = (v: Pick<PositionView, "key" | "market">) => v.key === marketKey(v.market);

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
 * for the wallet. For an `exit`, a rise its factory has scheduled before the plan's deadline counts (exitFeeBps): the
 * current factory's schedule comes with the fresh snapshot, an older one's is read. A schedule that couldn't be read
 * plans on today's fee: an exit is never refused over it, and the manage panel says the schedule couldn't be checked
 * (2026-10-29 final F-10, the lead's call). A rise landing first can then revert it; trying again plans on that.
 */
export async function freshFeeBps(
  client: Pick<PublicClient, "readContract">,
  view: Pick<PositionView, "ref" | "key" | "market">,
  fresh: Pick<MarketSnapshotBase, "tradeFeeBps" | "timestamp" | "nextFeeBps" | "nextFeeFrom">,
  o: { exit?: boolean } = {},
): Promise<number> {
  const factory = o.exit ? scheduleFactory(view.ref) : null;
  const carried = factory && canAdd(view) ? snapFeeSchedule(fresh) : undefined;
  const [fee, schedule] = await Promise.all([
    feeNow(client, view, fresh),
    !factory ? null : carried !== undefined ? carried : readFeeSchedule(client, factory, view.market.id).catch(() => null),
  ]);
  return exitFeeBps(fee, schedule, fresh.timestamp);
}

async function feeNow(
  client: Pick<PublicClient, "readContract">,
  view: Pick<PositionView, "ref" | "key" | "market">,
  fresh: Pick<MarketSnapshotBase, "tradeFeeBps">,
): Promise<number> {
  if (view.ref.role === "wallet") return 0;
  if (canAdd(view)) return fresh.tradeFeeBps;
  if (!view.ref.factory || view.ref.version === null || view.ref.version < 7) return 0;
  const bps = await client.readContract({ address: view.ref.factory, abi: accountFactoryAbi, functionName: "feeBps", args: [view.market.id] });
  return Number(bps);
}

/**
 * The connected wallet's holdings in every market read so far, priced or not (splitHoldings). One multicall per
 * refresh, which follows the market reads.
 */
function useHoldingsQuery<T>(select: (h: Holdings) => T) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const reads = useMarketReads();
  return useQuery({
    queryKey: [...skateKeys.positions(chainId, address), reads.dataUpdatedAt],
    enabled: !!deployment && !!client && !!address && !!reads.data,
    placeholderData: keepForSameWallet(chainId, address),
    select,
    queryFn: async (): Promise<Holdings> => {
      const r = reads.data!;
      const snaps = deployment!.markets.map((m) => r.priced[marketKey(m)] ?? r.unpriced[marketKey(m)]).filter((s): s is AnyMarketSnapshot => !!s);
      const unreadMarkets = deployment!.markets.filter((m) => !r.priced[marketKey(m)] && !r.unpriced[marketKey(m)]).map(marketKey);
      // readHoldings reads only each snapshot's market, totals and fee, which a market with no price has too.
      return splitHoldings(await readHoldings(client!, deployment!, address as Address, snaps), unreadMarkets);
    },
  });
}

/**
 * The connected wallet's positions in every market with a price: the current account's view of each market (empty or
 * not), plus a view for every other holder with something there.
 */
export function useHoldings<T = MarketViews[]>(select?: (ms: MarketViews[]) => T) {
  const pick = useCallback((h: Holdings) => (select ? select(h.views) : (h.views as T)), [select]);
  return useHoldingsQuery(pick);
}

const allHoldings = (h: Holdings) => h;

/** Positions on markets with no price, and those markets' unread holders (Holdings.unpriced, unpricedUnread). */
export const useUnpricedHoldings = () => useHoldingsQuery(allHoldings);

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
  /** A read failed: a permission left on may be missing above (2026-10-29 final F-10). */
  unknown?: boolean;
}

export type PermissionOffer = { kind: "account"; account: Address } | { kind: "adapter" } | { kind: "successor"; from: Address; to: Address };

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/**
 * A read the contract answered: it reverted with data, or there was nothing to decode (no code, or no such function).
 * Anything else, a node's limit or internal error or a revert with no data among them, may hide an answer, so it is no
 * read at all (2026-10-29 final F-10).
 */
const contractAnswered = (e: unknown) =>
  e instanceof BaseError &&
  !!e.walk(
    (x) =>
      x instanceof ContractFunctionZeroDataError ||
      x instanceof AbiDecodingZeroDataError ||
      (x instanceof ContractFunctionRevertedError && !!x.raw && x.raw !== "0x" && isHex(x.raw)),
  );

/** successor() came with account v4; older accounts have no grant to read. */
const SUCCESSOR_FROM = 4;

/**
 * Permissions to offer turning off: a wallet permission an account kept; Morpho's adapter, once the wallet holds no
 * position the older bundles still manage; and an old account's successor permission, once its last market has moved
 * (not before: each later move needs it). A position on a market with no price counts as held: it still moves and
 * closes through those permissions (2026-10-29 final N-8). Nothing while any holder or market couldn't be read: a
 * position there may still need them (R-1).
 */
export function permissionOffers(
  s: PermissionState,
  h: Pick<Holdings, "views" | "unpriced" | "unpricedUnread" | "unreadMarkets">,
  d: SkateDeployment,
): PermissionOffer[] {
  if (h.views.some((m) => m.unreadable.length) || h.unpricedUnread.length || h.unreadMarkets.length) return [];
  const open: Pick<PositionView, "holder">[] = [...openViews(h.views), ...h.unpriced];
  const held = new Set(open.map((v) => v.holder.address.toLowerCase()));
  const walletHolds = open.some((v) => v.holder.kind === "wallet");
  return [
    ...s.walletTo.map((account): PermissionOffer => ({ kind: "account", account })),
    ...(s.adapter && d.accounts && !walletHolds ? [{ kind: "adapter" } as const] : []),
    ...s.successors.filter((g) => !held.has(g.from.toLowerCase())).map((g): PermissionOffer => ({ kind: "successor", ...g })),
  ];
}

/**
 * What permissionOffers needs: one read per grant, and each old account's successor. A failed grant read leaves that
 * grant out and marks the state `unknown`, so the app says it couldn't check rather than that nothing is on.
 */
export async function readPermissions(client: PublicClient, d: SkateDeployment, wallet: Address): Promise<PermissionState> {
  const accounts = holdersOf(d, wallet).filter((r) => r.role !== "wallet");
  const old = accounts.filter((r) => r.role !== "current");
  let unknown = false;
  const allowed = (authorizer: Address, authorized: Address) =>
    client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "isAuthorized", args: [authorizer, authorized] }).catch(() => {
      unknown = true;
      return false;
    });
  const [walletTo, adapter, next] = await Promise.all([
    Promise.all(accounts.map((r) => allowed(wallet, r.address))),
    allowed(wallet, d.generalAdapter1),
    // successor() has one selector on every version that has it; an account never deployed answers nothing, which is
    // no grant to read. Any other failure is unknown.
    Promise.all(
      old.map((r) =>
        r.version !== null && r.version < SUCCESSOR_FROM
          ? ZERO_ADDRESS
          : client.readContract({ address: r.address, abi: accountAbi, functionName: "successor" }).catch((e: unknown) => {
              if (!contractAnswered(e)) unknown = true;
              return ZERO_ADDRESS;
            }),
      ),
    ),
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
    unknown,
  };
}

/** The wallet's permissions left on (readPermissions), refreshed after every Skate transaction, and soon after a failed read. */
export function usePermissions() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "permissions", address],
    enabled: !!deployment && !!client && !!address,
    staleTime: 60_000,
    refetchInterval: (q) => (q.state.data?.unknown ? 15_000 : false),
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
 * session market, so the app stops offering chunks there (calendarRanOut). A failed read is "failed" and holds chunks
 * too, so a stock market doesn't take an order whose fills may never land, while the form says it couldn't check
 * (2026-10-29 final R-5); null until it's read (chunksHeld holds chunks then too); "none" before v10, whose factories
 * have no calendar end.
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
  return q.data ?? (q.isError ? "failed" : null);
}

/**
 * What holds keeper fills: the sequencer as the keeper sees it, v9's exchange session, and where v10's holiday
 * calendar runs out (each null when unknown). `sequencerUnknown` and `sessionUnknown`: that read failed, so null there
 * doesn't mean "nothing holds them" (2026-10-29 final F-10).
 */
export function useKeeperState() {
  const sequencer = useSequencer();
  const session = useSessionClosed();
  const calendarEnd = useCalendarEnd();
  return {
    sequencer: sequencer.data ?? null,
    sessionClosed: session.data ?? null,
    calendarEnd,
    sequencerUnknown: sequencer.isError && sequencer.data === undefined,
    sessionUnknown: session.isError && session.data === undefined,
  };
}

/** Said where fills or opens would say what holds them, when that couldn't be checked. */
export const FILLS_UNKNOWN = "Couldn't check when fills run.";
export const CHAIN_UNKNOWN = "Couldn't check if the chain is behind.";

/**
 * Why chunk fills wait (fillPause, with `resumesIn` when the factory's window is known) and a word for opens
 * (chainLag), or that they couldn't be checked: a failed sequencer read, or on a session market a failed session read,
 * says so instead of nothing.
 */
export function gateWords(p: {
  session: boolean;
  sessionClosed: boolean | null;
  sessionUnknown: boolean;
  sequencer: SequencerState | null;
  sequencerUnknown: boolean;
  resumesIn?: string | null;
}): { fills: string | null; opens: string | null } {
  const unknown = p.sequencerUnknown || (p.session && p.sessionUnknown);
  return {
    fills: fillPause(p) ?? (unknown ? FILLS_UNKNOWN : null),
    opens: chainLag(p.sequencer) ?? (p.sequencerUnknown ? CHAIN_UNKNOWN : null),
  };
}

/**
 * Why chunk fills on `snap`'s market wait right now (fillPause), and a word for opens while the chain lags (chainLag).
 * Both null when nothing holds them. `snap` may be one without a price: the guard needs none. With the factory's
 * `closures` read, a closed session says when fills resume (2026-10-29 final N-13).
 */
export function useKeeperGate(snap: Pick<MarketSnapshot, "guard" | "guardUnknown"> | undefined, closures?: readonly Closure[]) {
  const { sequencer, sessionClosed, calendarEnd, sequencerUnknown, sessionUnknown } = useKeeperState();
  const nowMs = useNowMs(60_000);
  const session = !!snap?.guard?.session;
  // An unread guard holds chunks: whether the market keeps exchange hours is unknown (2026-10-29 final F-06).
  const held = chunksHeld({ session, guardUnknown: !!snap?.guardUnknown, calendarEnd, nowS: nowMs / 1000 });
  const resumesIn = session && closures ? fillsResumeIn(nowMs, closures) : null;
  return {
    ...gateWords({ session, sessionClosed, sessionUnknown, sequencer, sequencerUnknown, resumesIn }),
    /** No chunk orders on this market now: its calendar has run out or hasn't been read, or its guard couldn't be read. */
    chunksHeld: held !== null,
    /** Why chunks are held (chunksHeld), for the form's words (useTrade's chunksHeldText). */
    held,
  };
}

/** Every non-empty position, one per holder: Portfolio's rows. */
export const usePositionRows = () => useHoldings(openViews);

/** One view per market, the holder closest to liquidation: the liquidation watcher's. */
export const usePositions = () => useHoldings(watchViews);

/** One market's views (by market key): the current holder's (where a trade goes) and the other holders there. */
export function useMarketViews(key: string) {
  const select = useCallback((ms: MarketViews[]) => ms.find((m) => marketKey(m.market) === key) ?? null, [key]);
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
    queryKey: [...skateKeys.wallet(chainId, market ? marketKey(market) : "", address), spender],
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
