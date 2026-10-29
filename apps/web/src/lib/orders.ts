import {
  accountAbi,
  cancelOrderTx,
  holdersOf,
  readOrders,
  type ChunkOrder,
  type MarketSnapshot,
  type SkateDeployment,
  type SkateMarket,
} from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Address, Hex, PublicClient } from "viem";
import { useConfig } from "wagmi";
import { getAccount, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { friendlyError } from "./errors";
import { fillPause } from "./hours";
import { assertNotReplaced, type ReplacedReason } from "./tx";
import { skateKeys, useHolder, useKeeperState, useNetwork, useRefreshSkate, useSkateClient, useSnapshots } from "./skate";

/**
 * Chunk orders for the island: the account's live orders, plus ones that just ended (done or stopped) until they're
 * dismissed. The chain knows amounts; what the user picked (leverage) and the expected saving come from the trade
 * that placed the order, kept in localStorage.
 */

export interface OrderMeta {
  symbol: string;
  lev: number;
  chunks: number;
  /** Expected saving over one trade, USDG raw units, as a string. */
  saving: string;
  placedAt: number;
}

const metaKey = (account: string, marketId: string) => `skate9:order:${account.toLowerCase()}:${marketId.toLowerCase()}`;

export function saveOrderMeta(account: Address, marketId: Hex, meta: OrderMeta) {
  try {
    localStorage.setItem(metaKey(account, marketId), JSON.stringify(meta));
  } catch {
    // Private mode or storage full: the island falls back to amounts from the chain.
  }
}

function readOrderMeta(account: Address, marketId: Hex): OrderMeta | null {
  try {
    const raw = localStorage.getItem(metaKey(account, marketId));
    return raw ? (JSON.parse(raw) as OrderMeta) : null;
  } catch {
    return null;
  }
}

export type IslandStatus = "filling" | "paused" | "done" | "stopped";

export interface IslandOrder {
  key: string;
  market: SkateMarket;
  status: IslandStatus;
  filled: number;
  total: number;
  /** The leverage the user picked, when known. */
  lev: number | null;
  /** Unix seconds when the next chunk is due, for a live order. */
  nextAt: number | null;
  /** Unix seconds when the whole order should be done, for a live order. */
  doneAt: number | null;
  /** USDG swapped so far and in total. */
  filledUsd: number;
  totalUsd: number;
  /** Expected saving over one trade for the whole order, in USD, when known. */
  saving: number | null;
  account: Address;
  /** Why fills wait, when the keeper holds them (the market's session, the sequencer); null otherwise. */
  why: string | null;
  /** On an account from an older skate9 version: the keeper doesn't fill it, Cancel frees its deposit. */
  legacy: boolean;
  /** A stopped order's deposit the account sent back, in USD, when known. */
  refunded?: number | null;
}

/** About a minute between fills: the keeper runs every minute, right after it pulls the pools back. */
const FILL_EVERY_S = 60;

export function toIsland(o: ChunkOrder, account: Address, paused: boolean, why: string | null, legacy = false): IslandOrder {
  const meta = readOrderMeta(account, o.market.id);
  const left = o.loanLeft + o.borrowLeft;
  const perChunk = o.chunksLeft > 0 ? Number(left) / o.chunksLeft / 1e6 : 0;
  const totalUsd = perChunk * o.chunksTotal;
  const nextAt = o.lastFill + Math.max(o.minInterval, FILL_EVERY_S);
  return {
    key: `${account}:${o.market.id}`,
    market: o.market,
    status: paused || why ? "paused" : "filling",
    why,
    filled: o.chunksTotal - o.chunksLeft,
    total: o.chunksTotal,
    lev: meta?.lev ?? null,
    nextAt,
    doneAt: nextAt + (o.chunksLeft - 1) * FILL_EVERY_S,
    filledUsd: totalUsd - Number(left) / 1e6,
    totalUsd,
    saving: meta ? Number(BigInt(meta.saving)) / 1e6 : null,
    account,
    legacy,
  };
}

/** Why an older account's order sits still: the keeper only fills the current version's orders. */
export const LEGACY_ORDER_WHY = "Old account, no more fills. Cancel to free the deposit.";

/**
 * Live orders on the wallet's skate9 accounts from older versions, each read with its version's ABI. At a release the
 * keeper stops filling them, but they stay live, their deposit reserved, until cancelled or expired: shown with Cancel,
 * they don't just vanish from the island (2026-10-29 S-17). A failed read counts as none.
 */
export async function readLegacyOrders(
  client: PublicClient,
  d: SkateDeployment,
  wallet: Address,
): Promise<{ account: Address; orders: ChunkOrder[] }[]> {
  // Chunk orders came with v7.
  const old = holdersOf(d, wallet).filter((r) => (r.role === "previous" || r.role === "older") && r.version !== null && r.version >= 7);
  const read = await Promise.all(old.map((r) => readOrders(client, d, r.address, r.version!).catch(() => [])));
  return old.map((r, i) => ({ account: r.address, orders: read[i]! })).filter((h) => h.orders.length > 0);
}

/** The island's view of older accounts' live orders: paused, with why and Cancel. */
export const legacyIsland = (held: { account: Address; orders: ChunkOrder[] }[]): IslandOrder[] =>
  held.flatMap((h) => h.orders.map((o) => toIsland(o, h.account, true, LEGACY_ORDER_WHY, true)));

/**
 * How an order that just left the live list ended, from the account's last OrderEnded for that market: done, or
 * stopped early (cancelled, expired, closed, delisted, or its market's pool replaced, which v11 ends at the next fill)
 * with the deposit it sent back, in USD.
 */
export async function endedHow(
  client: Pick<PublicClient, "getBlockNumber" | "getLogs">,
  account: Address,
  marketId: Hex,
): Promise<{ how: "done" | "stopped"; refunded: number | null }> {
  try {
    const latest = await client.getBlockNumber();
    const logs = await client.getLogs({
      address: account,
      event: accountAbi.find((x) => x.type === "event" && x.name === "OrderEnded") as never,
      args: { id: marketId } as never,
      fromBlock: latest > 50_000n ? latest - 50_000n : 0n,
      toBlock: latest,
    });
    const last = logs[logs.length - 1] as unknown as { args: { chunksLeft: bigint; refunded: bigint } } | undefined;
    if (!last || last.args.chunksLeft === 0n) return { how: "done", refunded: null };
    return { how: "stopped", refunded: last.args.refunded > 0n ? Number(last.args.refunded) / 1e6 : null };
  } catch {
    return { how: "done", refunded: null };
  }
}

/** The account's live orders, straight from the chain (one shared query). */
function useLiveOrders() {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const holder = useHolder();
  const account = holder.data?.kind === "account" && holder.data.deployed ? holder.data.address : undefined;
  const live = useQuery({
    queryKey: [...skateKeys.all(chainId), "orders", account],
    enabled: !!client && !!deployment && !!account,
    refetchInterval: 5_000,
    queryFn: () => readOrders(client!, deployment!, account!),
  });
  return { account, live, client };
}

/** Older accounts' live orders (readLegacyOrders): nothing fills them, so a slow refresh does. */
function useLegacyOrders() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const older = !!deployment && (!!deployment.previousAccounts || deployment.olderAccounts.length > 0);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "legacy-orders", address],
    enabled: !!client && older && !!address,
    refetchInterval: 60_000,
    queryFn: () => readLegacyOrders(client!, deployment!, address as Address),
  });
}

/** Whether the account has a live order on this market (the account takes one per market). */
export function useHasLiveOrder(marketId: Hex | undefined) {
  const { live } = useLiveOrders();
  return !!marketId && !!live.data?.some((o) => o.market.id.toLowerCase() === marketId.toLowerCase());
}

export function useOrders() {
  const { account, live, client } = useLiveOrders();
  const legacy = useLegacyOrders();
  const snaps = useSnapshots();
  const keeper = useKeeperState();

  // Orders seen live, so one that disappears can be shown as done or stopped until dismissed.
  const seen = useRef(new Map<string, IslandOrder>());
  const [ended, setEnded] = useState<IslandOrder[]>([]);

  const current = useMemo(() => {
    const old = legacyIsland(legacy.data ?? []);
    if (!account || !live.data) return old;
    // Fills wait while the price can't be used to add leverage (the factory's guard; the 30-minute hint without one).
    const waiting = (s: MarketSnapshot | undefined) => !!s && (s.openCheck !== null ? s.openCheck !== "ok" : s.priceStale);
    // And while the keeper holds them: a session market out of hours, or the sequencer behind or just back.
    const why = (s: MarketSnapshot | undefined) => fillPause({ session: !!s?.guard?.session, sessionClosed: keeper.sessionClosed, sequencer: keeper.sequencer });
    const now = live.data.map((o) => {
      const s = snaps.data?.[o.market.symbol];
      return toIsland(o, account, waiting(s), why(s));
    });
    return [...now, ...old];
  }, [account, live.data, legacy.data, snaps.data, keeper.sessionClosed, keeper.sequencer]);

  // Each chunk changes the position: refresh positions, balances and activity when one lands or an order ends.
  const refresh = useRefreshSkate();
  const progress = live.data?.map((o) => `${o.market.id}:${o.chunksLeft}`).join("|");
  const lastProgress = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (progress === undefined) return;
    if (lastProgress.current !== undefined && lastProgress.current !== progress) void refresh();
    lastProgress.current = progress;
  }, [progress, refresh]);

  useEffect(() => {
    if (!client || !live.data) return;
    const now = new Set(current.map((o) => o.key));
    for (const [key, last] of seen.current) {
      if (now.has(key)) continue;
      seen.current.delete(key);
      void endedHow(client, last.account, last.market.id).then(({ how, refunded }) =>
        setEnded((e) => [
          ...e.filter((x) => x.key !== key),
          { ...last, status: how, refunded, filled: how === "done" ? last.total : last.filled, filledUsd: how === "done" ? last.totalUsd : last.filledUsd, nextAt: null, doneAt: null },
        ]),
      );
    }
    for (const o of current) seen.current.set(o.key, o);
  }, [client, current, live.data]);

  // Done fades away by itself; stopped waits for a tap, since something didn't go as planned.
  useEffect(() => {
    if (!ended.some((e) => e.status === "done")) return;
    const id = setTimeout(() => setEnded((e) => e.filter((x) => x.status !== "done")), 9_000);
    return () => clearTimeout(id);
  }, [ended]);

  const orders = useMemo(() => [...current, ...ended.filter((e) => !current.some((c) => c.key === e.key))], [current, ended]);
  const dismiss = (key: string) => setEnded((e) => e.filter((x) => x.key !== key));
  return { orders, dismiss, refetch: live.refetch };
}

/** Unix seconds, ticking every second (for countdowns). */
export function useNow() {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** 101 → "1:41". */
export const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/** Cancel an order from the wallet: what's filled stays, the unused deposit comes back. */
export function useCancelOrder(o: Pick<IslandOrder, "account" | "market">, onDone?: () => void) {
  const config = useConfig();
  const { chainId } = useNetwork();
  const refresh = useRefreshSkate();
  const [state, setState] = useState<"idle" | "wallet" | "pending" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  // Held from the click to the receipt, so a second click can't send another cancel before the button disables.
  const busy = useRef(false);
  const cancel = async () => {
    if (busy.current) return;
    busy.current = true;
    setState("wallet");
    setError(null);
    try {
      const id = chainId as (typeof config)["chains"][number]["id"];
      if (getAccount(config).chainId !== chainId) await switchChain(config, { chainId: id });
      const tx = cancelOrderTx(o.account, o.market);
      const hash = await sendTransaction(config, { to: tx.to, data: tx.data, chainId: id });
      setState("pending");
      let replaced: ReplacedReason | undefined;
      const r = await waitForTransactionReceipt(config, { hash, chainId: id, onReplaced: (x) => void (replaced = x.reason) });
      // A receipt isn't success: a reverted cancel, or one the wallet cancelled or replaced, leaves the order filling.
      assertNotReplaced(replaced);
      if (r.status !== "success") throw new Error("Cancel reverted. The order is still filling.");
      setState("idle");
      void refresh();
      onDone?.();
    } catch (e) {
      console.warn("[skate9] cancel failed", e);
      setError(friendlyError(e, { symbol: o.market.symbol }));
      setState("error");
    } finally {
      busy.current = false;
    }
  };
  return { state, error, cancel };
}

/** The current account's live order on `symbol`, for the Portfolio strip on its row. */
export function useOrderFor(symbol: string) {
  const { orders } = useOrders();
  return orders.find((o) => o.market.symbol === symbol && !o.legacy && (o.status === "filling" || o.status === "paused")) ?? null;
}
