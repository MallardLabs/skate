import {
  deployments,
  FEED_STALE_AFTER_S,
  readMarketSnapshot,
  readPosition,
  readWallet,
  uniswapQuoter,
  tokenAbi,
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
 * `fullName` the token's own name; `issuer` who issues a yield-bearing token ("from Maple").
 */
export const MARKET_META: Record<string, { name: string; fullName?: string; kind: MarketKind; issuer?: string }> = {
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
  syrupUSDG: { name: "Syrup USDG", kind: "yield", issuer: "Maple" },
  ...(ENABLE_LAB && { LAB: { name: "Liquidation Lab", kind: "crypto" as const } }),
};
export const MARKET_ORDER = [
  "NVDA",
  "cbBTC",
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
 * Options for every plan that adds leverage: the equity cap, and how old a price may be. A stock's price freezes while
 * its market is closed (the 24/5 session's weekend). Morpho keeps lending and liquidating against that last price, so
 * skate9 lets you open on it too, accepting a price as old as the last close; the notice warns about the gap at the
 * open. A stale price at any other time means the feed is lagging, and adding leverage waits for it.
 */
export function increaseOptions(symbol: string, nowMs = Date.now()): { maxEquityLossBps: number; maxStalenessSeconds?: number } {
  const closedAt = marketMeta(symbol).kind === "stock" ? lastUsEquityClose(nowMs) : null;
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

export interface PositionView {
  market: SkateMarket;
  snap: MarketSnapshot;
  position: UserPosition;
}

/** The connected user's position in every market (including empty ones). */
export function usePositions() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const snaps = useSnapshots();
  return useQuery({
    queryKey: [...skateKeys.positions(chainId, address), snaps.dataUpdatedAt],
    enabled: !!deployment && !!client && !!address && !!snaps.data,
    placeholderData: (prev) => prev,
    queryFn: async (): Promise<PositionView[]> => {
      const data = snaps.data!;
      return Promise.all(
        deployment!.markets.map(async (market) => {
          const snap = data[market.symbol]!;
          return { market, snap, position: await readPosition(client!, deployment!, snap, address as Address) };
        }),
      );
    },
  });
}

export function useWalletState(market: SkateMarket | undefined) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery<WalletState>({
    queryKey: skateKeys.wallet(chainId, market?.symbol ?? "", address),
    enabled: !!deployment && !!client && !!address && !!market,
    refetchInterval: 20_000,
    queryFn: () => readWallet(client!, deployment!, market!, address as Address),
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
  return useMemo(() => (client && deployment ? uniswapQuoter(client, deployment) : undefined), [client, deployment]);
}

/** Invalidate every Skate read on the current chain (after a transaction lands). */
export function useRefreshSkate() {
  const qc = useQueryClient();
  const { chainId } = useNetwork();
  return useCallback(() => qc.invalidateQueries({ queryKey: skateKeys.all(chainId) }), [qc, chainId]);
}

export const hasPosition = (p: UserPosition) => p.collateral > 0n || p.borrowShares > 0n;
