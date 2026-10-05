import {
  deployments,
  readMarketSnapshot,
  readPosition,
  readWallet,
  swapperQuoter,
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
import { withLab } from "./lab";
import { chains, defaultChainId } from "./wagmi";

/** The SDK deployments, plus the dev-only LAB market when ENABLE_LAB. */
const appDeployments = ENABLE_LAB ? withLab(deployments) : deployments;

/** Market symbol → funding feed asset. */
export const FUNDING_ASSET: Record<string, string> = { cbBTC: "BTC", NVDA: "NVDA", MSTR: "MSTR" };

/** Display order and descriptions for the known markets. */
export const MARKET_META: Record<string, { name: string; kind: "crypto" | "stock" }> = {
  NVDA: { name: "NVIDIA", kind: "stock" },
  MSTR: { name: "Strategy", kind: "stock" },
  cbBTC: { name: "Coinbase Wrapped BTC", kind: "crypto" },
  ...(ENABLE_LAB && { LAB: { name: "Liquidation Lab", kind: "crypto" as const } }),
};
export const MARKET_ORDER = ["NVDA", "cbBTC", "MSTR", ...(ENABLE_LAB ? ["LAB"] : [])];

export const sortMarkets = <T extends { symbol: string }>(ms: T[]) =>
  [...ms].sort((a, b) => MARKET_ORDER.indexOf(a.symbol) - MARKET_ORDER.indexOf(b.symbol));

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
  return useMemo(() => (client && deployment ? swapperQuoter(client, deployment) : undefined), [client, deployment]);
}

/** Invalidate every Skate read on the current chain (after a transaction lands). */
export function useRefreshSkate() {
  const qc = useQueryClient();
  const { chainId } = useNetwork();
  return useCallback(() => qc.invalidateQueries({ queryKey: skateKeys.all(chainId) }), [qc, chainId]);
}

export const hasPosition = (p: UserPosition) => p.collateral > 0n || p.borrowShares > 0n;
