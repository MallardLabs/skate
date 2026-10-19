import {
  deployments,
  FEED_STALE_AFTER_S,
  readHolder,
  readMarketSnapshot,
  readPosition,
  readPreviousAccount,
  readWallet,
  marketQuoter,
  tokenAbi,
  type Holder,
  type MarketSnapshot,
  type SkateDeployment,
  type SkateMarket,
  type UserPosition,
  type WalletState,
} from "@skate/sdk";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { Address, PublicClient } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { ENABLE_LAB } from "./env";
import { lastUsEquityClose } from "./hours";
import { withLab } from "./lab";
import { chains, defaultChainId } from "./wagmi";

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
};

/** Longs trade "stock" and "crypto" markets; Earn loops "yield" markets (a yield-bearing dollar against USDG). */
export type MarketKind = "crypto" | "stock" | "yield";

/**
 * Descriptions for the known markets. `name` is the short brand name used in copy ("leverage on NVIDIA");
 * `fullName` the token's own name; `issuer` who issues a yield-bearing token ("from Spark"). A `retired` market takes no
 * new positions in the app (whether or not the account factory still lists it); open ones show and close as usual.
 */
export const MARKET_META: Record<string, { name: string; fullName?: string; kind: MarketKind; issuer?: string; retired?: boolean }> = {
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
  ...(ENABLE_LAB ? ["LAB"] : []),
];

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
 * The chain the app reads from: the wallet's chain when it's one we support, otherwise the default.
 * `walletMismatch` is true when a connected wallet is on a different chain than where we'd send transactions.
 */
export function useNetwork() {
  const { chainId: walletChainId, isConnected, address } = useAccount();
  const supported = walletChainId !== undefined && chains.some((c) => c.id === walletChainId);
  const chainId = isConnected && supported ? walletChainId! : defaultChainId;
  const deployment = appDeployments[chainId];
  const status: NetworkStatus =
    isConnected && !supported
      ? { kind: "unsupported", chainId: walletChainId! }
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
  /**
   * Who holds it on Morpho: the skate9 account, the wallet's account on the previous skate9 version (`previous`, to be
   * moved), or the wallet for positions opened before accounts.
   */
  holder: Holder;
}

/**
 * skate9's fee on each trade of a position held by `holder`, in bps: the current account version charges the market's
 * fee; the wallet and the previous version's account charge none. No holder yet (not connected) counts as the account
 * a first trade would open.
 */
export const tradeFeeBpsFor = (snap: Pick<MarketSnapshot, "tradeFeeBps">, holder: Holder | undefined): number =>
  holder?.kind === "wallet" || (holder?.kind === "account" && holder.previous) ? 0 : snap.tradeFeeBps;

/** The wallet's account on the previous skate9 version, when it has one (its positions are moved to the new one). */
export function usePreviousAccount() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: [...skateKeys.holder(chainId, address), "previous"],
    enabled: !!deployment?.previousAccounts && !!client && !!address,
    staleTime: 60_000,
    queryFn: () => readPreviousAccount(client!, deployment!, address as Address),
  });
}

/**
 * The connected user's position in every market (including empty ones), one per market: the account's, unless only
 * the wallet's account on the previous skate9 version holds one there (to be moved), or only the wallet (a position
 * from before accounts, still managed with the old bundles).
 */
export function usePositions() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const snaps = useSnapshots();
  const holder = useHolder();
  const previous = usePreviousAccount();
  const prev = previous.data ?? null;
  return useQuery({
    queryKey: [...skateKeys.positions(chainId, address), snaps.dataUpdatedAt, holder.data?.address, holder.data?.kind === "account" && holder.data.deployed, prev],
    enabled: !!deployment && !!client && !!address && !!snaps.data && !!holder.data && (!deployment.previousAccounts || previous.isFetched),
    placeholderData: (prev) => prev,
    queryFn: async (): Promise<PositionView[]> => {
      const data = snaps.data!;
      const h = holder.data!;
      const wallet: Holder = { kind: "wallet", address: address as Address };
      return Promise.all(
        deployment!.markets.map(async (market): Promise<PositionView> => {
          const snap = data[market.symbol]!;
          if (h.kind === "wallet") {
            return { market, snap, holder: h, position: await readPosition(client!, deployment!, snap, h.address) };
          }
          const old: Holder | null = prev ? { kind: "account", address: prev, deployed: true, previous: true } : null;
          const [inAccount, inWallet, inOld] = await Promise.all([
            h.deployed ? readPosition(client!, deployment!, snap, h.address) : Promise.resolve(EMPTY),
            readPosition(client!, deployment!, snap, wallet.address),
            old ? readPosition(client!, deployment!, snap, old.address) : Promise.resolve(EMPTY),
          ]);
          if (!hasPosition(inAccount) && old && hasPosition(inOld)) return { market, snap, holder: old, position: inOld };
          if (!hasPosition(inAccount) && hasPosition(inWallet)) return { market, snap, holder: wallet, position: inWallet };
          return { market, snap, holder: h, position: inAccount };
        }),
      );
    },
  });
}

const EMPTY: UserPosition = { collateral: 0n, borrowShares: 0n, debt: 0n };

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
