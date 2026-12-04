import { collateralValue, readActivity, type ActivityItem, type LogScanStore, type SkateMarket } from "@skate/sdk";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { Address } from "viem";
import { partsOf, pricesAt } from "./pnl";
import { skateKeys, useHolder, useNetwork, useSkateClient } from "./skate";

const SCAN_PREFIX = "skate9:logs:";

/**
 * Activity's log scans, kept across reloads so a visit asks only for the blocks since the last one. Anything on this
 * origin can write localStorage: readActivity drops an entry that isn't a scan of its own query (2026-10-29 final F-08).
 */
export const scanStore: LogScanStore = {
  get: (key) => {
    try {
      return localStorage.getItem(SCAN_PREFIX + key);
    } catch {
      return null;
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(SCAN_PREFIX + key, value);
    } catch {
      // Storage full or blocked: the scan is still kept for this page.
    }
  },
  remove: (key) => {
    try {
      localStorage.removeItem(SCAN_PREFIX + key);
    } catch {
      // Blocked: nothing to remove.
    }
  },
};

/**
 * The connected user's Morpho history on the read chain, newest first: the wallet's own, its skate9 account's (once
 * deployed) and its accounts' on earlier versions (a moved position keeps its history, and an old account's own
 * position gets one). Several holders can hold one market: take each position's actions with positionLeg. Lives
 * under skateKeys.all, so it refreshes after every Skate transaction; each refresh asks only for the blocks since the
 * last (scanStore keeps them across reloads).
 */
export function useActivity() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const holder = useHolder();
  const account = holder.data?.kind === "account" && holder.data.deployed ? holder.data.address : undefined;
  return useQuery<ActivityItem[]>({
    queryKey: [...skateKeys.all(chainId), "activity", address, account],
    enabled: !!deployment && !!client && !!address && !!holder.data,
    refetchInterval: 30_000,
    queryFn: () => readActivity(client!, deployment!, address as Address, { account, earlierAccounts: true, store: scanStore }),
  });
}

/** Where an item's oracle price sits in useActivityPrices' answer. */
export const priceKey = (i: Pick<ActivityItem, "market" | "blockNumber">) => `${i.market?.id.toLowerCase()}:${i.blockNumber}`;

/** An item's prices by block, from useActivityPrices' answer. */
export const priceAtFor =
  (prices: ReadonlyMap<string, bigint>, i: Pick<ActivityItem, "market">) =>
  (blockNumber: bigint): bigint | undefined =>
    prices.get(priceKey({ market: i.market, blockNumber }));

/**
 * What an item's collateral change was worth in USDG (raw): each of its parts at its own block's price, so a chunk
 * order's later fills count at theirs (A:F-09). Undefined while any part is unpriced.
 */
export function collateralWorth(i: ActivityItem, priceAt: (block: bigint) => bigint | undefined): bigint | undefined {
  let sum = 0n;
  for (const p of partsOf(i)) {
    if (p.collateralDelta === 0n) continue;
    const price = priceAt(p.blockNumber);
    if (price === undefined) return undefined;
    sum += p.collateralDelta < 0n ? -collateralValue(-p.collateralDelta, price) : collateralValue(p.collateralDelta, price);
  }
  return sum < 0n ? -sum : sum;
}

/** Every block Activity needs a price at, by market: each collateral change's, and each chunk fill's. */
export function blocksToPrice(items: readonly ActivityItem[]): { market: SkateMarket; blocks: bigint[] }[] {
  const m = new Map<string, { market: SkateMarket; blocks: Set<bigint> }>();
  for (const i of items) {
    if (!i.market || (i.collateralDelta === 0n && !i.liquidation)) continue;
    const e = m.get(i.market.id) ?? { market: i.market, blocks: new Set<bigint>() };
    e.blocks.add(i.blockNumber);
    for (const f of i.chunks?.fills ?? []) e.blocks.add(f.blockNumber);
    m.set(i.market.id, e);
  }
  return [...m.values()].map((e) => ({ market: e.market, blocks: [...e.blocks].sort((a, b) => (a < b ? -1 : 1)) }));
}

/**
 * The oracle price at every block blocksToPrice names, by priceKey, so Activity can say what each change was worth
 * then. One query per market; prices P&L already read are reused. Missing until read, or when a block can't be priced.
 */
export function useActivityPrices(items: readonly ActivityItem[] | undefined): Map<string, bigint> {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const qc = useQueryClient();
  const byMarket = useMemo(() => blocksToPrice(items ?? []), [items]);
  const combine = useCallback(
    (results: { data?: (readonly [bigint, bigint])[] }[]) => {
      const out = new Map<string, bigint>();
      results.forEach((r, k) => {
        for (const [b, p] of r.data ?? []) out.set(priceKey({ market: byMarket[k]!.market, blockNumber: b }), p);
      });
      return out;
    },
    [byMarket],
  );
  return useQueries({
    combine,
    queries: byMarket.map(({ market, blocks }) => ({
      queryKey: ["activity-prices", chainId, market.id, blocks.map(String)],
      enabled: !!client && !!deployment && blocks.length > 0,
      staleTime: Number.POSITIVE_INFINITY,
      retry: 1,
      // A block nothing can price leaves only that one out.
      queryFn: async () => [...(await pricesAt(qc, client!, deployment!, chainId, market, blocks))],
    })),
  });
}
