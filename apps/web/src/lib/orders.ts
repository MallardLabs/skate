import {
  accountAbi,
  cancelOrderTx,
  chainProfile,
  holdersOf,
  marketKey,
  readOrders,
  readSessionCalendar,
  toHuman,
  type ChunkOrder,
  type MarketSnapshot,
  type SessionCalendar,
  type SkateDeployment,
  type SkateMarket,
} from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Address, Hex, PublicClient } from "viem";
import { useConfig } from "wagmi";
import { getAccount, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { friendlyError } from "./errors";
import { fillPause, fillsResumeIn, reopensFor, type SequencerState } from "./hours";
import { assertNotReplaced, type ReplacedReason } from "./tx";
import { FILLS_UNKNOWN, skateKeys, useHolder, useKeeperState, useMarketReads, useNetwork, useRefreshSkate, useSkateClient } from "./skate";

/**
 * Chunk orders for the island: the account's live orders, plus ones that just ended (done or stopped) until they're
 * dismissed. The chain knows amounts; what the user picked (leverage) and the expected saving come from the trade
 * that placed the order, kept in localStorage.
 */

export interface OrderMeta {
  symbol: string;
  lev: number;
  chunks: number;
  /** Expected saving over one trade, in the loan token's raw units, as a string. */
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

/** Whether a stored entry is what saveOrderMeta writes. */
function isOrderMeta(v: unknown): v is OrderMeta {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    typeof m.symbol === "string" &&
    typeof m.lev === "number" &&
    Number.isFinite(m.lev) &&
    m.lev > 0 &&
    Number.isInteger(m.chunks) &&
    typeof m.saving === "string" &&
    /^-?\d{1,40}$/.test(m.saving) &&
    typeof m.placedAt === "number" &&
    Number.isFinite(m.placedAt)
  );
}

/**
 * The stored details of the order on `marketId`, or null. Anything on this origin can write localStorage, and the island
 * renders in the root layout: an entry that isn't saveOrderMeta's shape is dropped, never thrown on (2026-10-29 final
 * F-07, the C68 fix that hadn't reached this file).
 */
function readOrderMeta(account: Address, marketId: Hex): OrderMeta | null {
  const key = metaKey(account, marketId);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const v = parseJson(raw);
    if (isOrderMeta(v)) return v;
    localStorage.removeItem(key);
    return null;
  } catch {
    return null;
  }
}

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/** "ended": it left the live list and how can't be read (no OrderEnded found), so it's neither done nor stopped. */
export type IslandStatus = "filling" | "paused" | "done" | "stopped" | "ended";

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
  /** What has gone into the buys so far and in total, in USD: the deposit and the borrow, skate9's fee included. */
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
  const decimals = o.market.loan.decimals;
  const left = toHuman(o.loanLeft + o.borrowLeft, decimals);
  const perChunk = o.chunksLeft > 0 ? left / o.chunksLeft : 0;
  const totalUsd = perChunk * o.chunksTotal;
  // One fill a keeper run at most, and none sooner than the order's own interval allows (2026-10-29 final D-19).
  const every = Math.max(o.minInterval, FILL_EVERY_S);
  const nextAt = o.lastFill + every;
  return {
    key: `${account}:${o.market.id}`,
    market: o.market,
    status: paused || why ? "paused" : "filling",
    why,
    filled: o.chunksTotal - o.chunksLeft,
    total: o.chunksTotal,
    lev: meta?.lev ?? null,
    nextAt,
    doneAt: nextAt + (o.chunksLeft - 1) * every,
    filledUsd: totalUsd - left,
    totalUsd,
    saving: meta ? toHuman(BigInt(meta.saving), decimals) : null,
    account,
    legacy,
  };
}

/** What the island reads about a market, priced or not. */
export type IslandSnap = Pick<MarketSnapshot, "openCheck" | "guard" | "guardUnknown"> & { priceStale: boolean; priceUnavailable?: boolean };

/** What else decides a live order's line: the keeper's holds, whether the snapshots have answered, the calendar. */
export interface IslandReads {
  /** The keeper's holds (useKeeperState): `*Unknown` when that read failed and none came before. */
  keeper: { sessionClosed: boolean | null; sequencer: SequencerState | null; sessionUnknown?: boolean; sequencerUnknown?: boolean };
  /** The snapshot query has answered or failed: a market missing from it then couldn't be read (not still loading). */
  snapsRead: boolean;
  /** The current factory's session calendar, once read. */
  calendar: SessionCalendar | undefined;
  nowS: number;
}

/**
 * Whether a live order's fills wait, and why in a few words. What can't be read says so instead of saying nothing: the
 * market's snapshot, its guard (whether it keeps exchange hours at all), its price check (2026-10-29 final F-06, F-10).
 * On a closed stock market the factory's calendar says whether the order outlives the closure (F-05).
 */
export function orderState(o: Pick<ChunkOrder, "deadline">, s: IslandSnap | undefined, at: IslandReads): { paused: boolean; why: string | null } {
  const { sessionClosed, sequencer } = at.keeper;
  if (!s) return at.snapsRead ? { paused: true, why: "Couldn't check this market right now." } : { paused: false, why: fillPause({ session: false, sessionClosed, sequencer }) };
  if (s.guardUnknown) return { paused: true, why: "Couldn't check this market's hours." };
  if (s.priceUnavailable) return { paused: true, why: "No price right now." };
  if (s.openCheck === "unknown") return { paused: true, why: "Couldn't check the price." };
  // The chain's own answers, said as what they are (2026-10-29 final N-4).
  if (s.openCheck === "pool") return { paused: true, why: "Pool is far under the price." };
  if (s.openCheck === "refused") return { paused: true, why: "Price check says no for now." };
  // Fills wait while the price can't be used to add leverage (the factory's guard; the 30-minute hint without one).
  const paused = s.openCheck !== null ? s.openCheck !== "ok" : s.priceStale;
  // And while the keeper holds them: a session market out of hours, or the sequencer behind or just back. When either
  // couldn't be read, the line says so (as the form does, skate.ts gateWords).
  const session = !!s.guard?.session;
  const reopens = session && sessionClosed && at.calendar ? reopensFor(o.deadline, at.nowS, at.calendar) : undefined;
  // When the factory lets fills land again, which can be after the market itself opens (2026-10-29 final N-13).
  const resumesIn = reopens === "open" ? fillsResumeIn(at.nowS * 1000, at.calendar!.closures) : null;
  const unknown = !!at.keeper.sequencerUnknown || (session && !!at.keeper.sessionUnknown);
  return { paused, why: fillPause({ session, sessionClosed, sequencer, reopens, resumesIn }) ?? (unknown ? FILLS_UNKNOWN : null) };
}

/** Why an older account's order sits still: the keeper only fills the current version's orders. */
export const LEGACY_ORDER_WHY = "Old account, no more fills. Cancel to free the deposit.";

/** Said in the island while older accounts' orders can't be read and never have been. */
export const OLDER_UNREAD = "Couldn't check older orders.";

/**
 * Live orders on the wallet's skate9 accounts from older versions, each read with its version's ABI. At a release the
 * keeper stops filling them, but they stay live, their deposit reserved, until cancelled or expired: shown with Cancel,
 * they don't just vanish from the island (2026-10-29 S-17). A failed read fails the answer, so the island keeps the last
 * one it had instead of taking a live order for ended (2026-10-29 final F-13).
 */
export async function readLegacyOrders(
  client: PublicClient,
  d: SkateDeployment,
  wallet: Address,
): Promise<{ account: Address; orders: ChunkOrder[] }[]> {
  // Chunk orders came with v7.
  const old = holdersOf(d, wallet).filter((r) => (r.role === "previous" || r.role === "older") && r.version !== null && r.version >= 7);
  const read = await Promise.all(old.map((r) => readOrders(client, d, r.address, r.version!)));
  return old.map((r, i) => ({ account: r.address, orders: read[i]! })).filter((h) => h.orders.length > 0);
}

/** The island's view of older accounts' live orders: paused, with why and Cancel. */
export const legacyIsland = (held: { account: Address; orders: ChunkOrder[] }[]): IslandOrder[] =>
  held.flatMap((h) => h.orders.map((o) => toIsland(o, h.account, true, LEGACY_ORDER_WHY, true)));

/** How an order that left the live list ended (endedHow). */
export interface Ended {
  how: "done" | "stopped" | "unknown";
  refunded: number | null;
}

/** How far back endedHow looks for an end the live list missed for a while, where the chain's RPC answers that far. */
const ENDED_LOOKBACK = 50_000n;

/**
 * How an order that just left the live list ended, from the account's last OrderEnded for that market: done, or
 * stopped early (cancelled, expired, closed, delisted, or its market's pool replaced, which v11 ends at the next fill)
 * with the deposit it sent back, in USD. Every end emits OrderEnded, so none found, or a log read that fails, is
 * unknown, never done (2026-10-29 final F-13).
 */
export async function endedHow(
  client: Pick<PublicClient, "chain" | "getBlockNumber" | "getLogs">,
  account: Address,
  market: Pick<SkateMarket, "id" | "loan">,
): Promise<Ended> {
  const { logRange, logReorgMargin } = chainProfile(client.chain?.id);
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  try {
    const latest = await client.getBlockNumber();
    const since = (span: bigint) =>
      client.getLogs({
        address: account,
        event: accountAbi.find((x) => x.type === "event" && x.name === "OrderEnded") as never,
        args: { id: market.id } as never,
        fromBlock: latest > span ? latest - span : 0n,
        toBlock: latest,
      });
    // The live list is read every few seconds, so the end is usually minutes old: about five minutes of blocks is a
    // span every RPC answers, Base Sepolia's public one (200 blocks at most) among them (round 3).
    let logs = await since(min(logReorgMargin, logRange));
    // None there: it ended while the list wasn't read (a tab in the background). Look further, as far as the RPC goes.
    if (logs.length === 0) logs = await since(min(ENDED_LOOKBACK, logRange));
    const last = logs[logs.length - 1] as unknown as { args: { chunksLeft: bigint; refunded: bigint } } | undefined;
    if (!last) return { how: "unknown", refunded: null };
    if (last.args.chunksLeft === 0n) return { how: "done", refunded: null };
    return { how: "stopped", refunded: last.args.refunded > 0n ? toHuman(last.args.refunded, market.loan.decimals) : null };
  } catch {
    return { how: "unknown", refunded: null };
  }
}

/** The island's line for an order that left the live list, once endedHow has said how: only done shows it all filled. */
export function endedOrder(last: IslandOrder, e: Ended): IslandOrder {
  const done = e.how === "done";
  return {
    ...last,
    status: e.how === "unknown" ? "ended" : e.how,
    refunded: e.refunded,
    filled: done ? last.total : last.filled,
    filledUsd: done ? last.totalUsd : last.filledUsd,
    nextAt: null,
    doneAt: null,
  };
}

/** The current factory's session calendar (readSessionCalendar): stock markets' chunk deadlines, and the island's holds. */
export function useSessionCalendar() {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "session-calendar"],
    enabled: !!client && !!deployment,
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
    queryFn: () => readSessionCalendar(client!, deployment!),
  });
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
  // Every market's read, priced or not: an unpriced market's order says so, a market never read says it's unknown.
  const reads = useMarketReads();
  const keeper = useKeeperState();
  const calendar = useSessionCalendar();

  // Orders seen live, so one that disappears can be shown as done or stopped until dismissed.
  const seen = useRef(new Map<string, IslandOrder>());
  const [ended, setEnded] = useState<IslandOrder[]>([]);

  const current = useMemo(() => {
    const old = legacyIsland(legacy.data ?? []);
    if (!account || !live.data) return old;
    const at: IslandReads = {
      keeper: { sessionClosed: keeper.sessionClosed, sequencer: keeper.sequencer, sessionUnknown: keeper.sessionUnknown, sequencerUnknown: keeper.sequencerUnknown },
      snapsRead: reads.isError || reads.data !== undefined,
      calendar: calendar.data,
      nowS: Math.floor(Date.now() / 1000),
    };
    const now = live.data.map((o) => {
      const s: IslandSnap | undefined = reads.data?.priced[marketKey(o.market)] ?? reads.data?.unpriced[marketKey(o.market)];
      const { paused, why } = orderState(o, s, at);
      return toIsland(o, account, paused, why);
    });
    return [...now, ...old];
  }, [
    account,
    live.data,
    legacy.data,
    reads.data,
    reads.isError,
    keeper.sessionClosed,
    keeper.sequencer,
    keeper.sessionUnknown,
    keeper.sequencerUnknown,
    calendar.data,
  ]);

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
      void endedHow(client, last.account, last.market).then((how) => setEnded((e) => [...e.filter((x) => x.key !== key), endedOrder(last, how)]));
    }
    for (const o of current) seen.current.set(o.key, o);
  }, [client, current, live.data]);

  // Done fades away by itself; stopped (or ended, how unknown) waits for a tap, since something didn't go as planned.
  useEffect(() => {
    if (!ended.some((e) => e.status === "done")) return;
    const id = setTimeout(() => setEnded((e) => e.filter((x) => x.status !== "done")), 9_000);
    return () => clearTimeout(id);
  }, [ended]);

  const orders = useMemo(() => [...current, ...ended.filter((e) => !current.some((c) => c.key === e.key))], [current, ended]);
  const dismiss = (key: string) => setEnded((e) => e.filter((x) => x.key !== key));
  // Older accounts' orders that couldn't be read, with no earlier answer to show: unknown, not none (2026-10-29 final F-10).
  const unread = legacy.isError && legacy.data === undefined ? OLDER_UNREAD : null;
  return { orders, dismiss, refetch: live.refetch, unread };
}

/** Unix seconds, ticking every second (for countdowns; hours.ts' useNowMs is the ms one). */
export function useNowS() {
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

/** The current account's live order on the market keyed `key` (marketKey), for the Portfolio strip on its row. */
export function useOrderFor(key: string) {
  const { orders } = useOrders();
  return orders.find((o) => marketKey(o.market) === key && !o.legacy && (o.status === "filling" || o.status === "paused")) ?? null;
}
