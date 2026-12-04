import type { AbiEvent, Address, Hex, PublicClient } from "viem";
import { chainProfile } from "./chains";

/*
 * Log scans that a public RPC answers. Robinhood Chain's refuses, measured 2026-12-04:
 *
 * - a list (several addresses, or several values for one topic) over more than logListRange blocks (100,000), so a
 *   scan from the deployment asks one address and one value per position, logRange (10M blocks) at a time;
 * - one HTTP batch of 40 such queries (35 pass), with a 429 for the whole batch;
 * - more than about 50 a second, sustained.
 *
 * So each client runs at most LOG_CONCURRENCY log queries at once (which also caps how many share a batch), a scan
 * keeps what it read, and a later one asks only for the blocks since: those fit in logListRange, so the queries for
 * one event across every holder and account go as one.
 */

/** A decoded log, as getLogs returns it. */
export interface ScannedLog {
  address?: Address;
  eventName: string;
  args: Record<string, unknown>;
  transactionHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  /** The block's time (unix seconds), where the RPC sends it with the log. Zero is no time (Robinhood Chain sends that). */
  blockTimestamp?: bigint | null;
}

/** One log query: one event at one address, with one value per indexed arg it names, from `from` (else the scan's). */
export interface LogQuery {
  address: Address;
  event: AbiEvent;
  args?: Record<string, unknown>;
  from?: bigint;
}

/**
 * Where scans are kept between page loads (the app's localStorage). Anything on the origin can write there: an entry
 * that isn't a scan of its own query is dropped and read again, never handed on (2026-10-29 final F-08).
 */
export interface LogScanStore {
  get(key: string): string | null | undefined;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** Log queries one client runs at once. Each takes about a third of a second, so about 18 a second at most. */
export const LOG_CONCURRENCY = 6;

const gates = new WeakMap<object, { active: number; queue: (() => void)[] }>();

/** Run `read` (a log query) once fewer than LOG_CONCURRENCY of `client`'s are running. */
export async function limitLogs<T>(client: object, read: () => Promise<T>): Promise<T> {
  let g = gates.get(client);
  if (!g) gates.set(client, (g = { active: 0, queue: [] }));
  const gate = g;
  // A slot that frees passes straight to the next in line, so `active` counts it throughout.
  if (gate.active < LOG_CONCURRENCY) gate.active++;
  else await new Promise<void>((resolve) => gate.queue.push(resolve));
  try {
    return await read();
  } finally {
    const next = gate.queue.shift();
    if (next) next();
    else gate.active--;
  }
}

/** One query's logs from block `from` to `done` (the head it last read, less the chain's reorg margin). */
interface LogScan {
  from: bigint;
  done: bigint;
  logs: ScannedLog[];
}

const scansByClient = new WeakMap<object, Map<string, LogScan>>();
const scansFor = (client: object) => {
  let s = scansByClient.get(client);
  if (!s) scansByClient.set(client, (s = new Map()));
  return s;
};

const lower = (v: unknown) => String(v).toLowerCase();
const queryKey = (q: LogQuery) => [q.address, q.event.name, ...Object.entries(q.args ?? {}).flat()].join(":").toLowerCase();

/** Whether `l` is one of `q`'s logs: its event, at its address, with its args. */
const matches = (q: LogQuery, l: ScannedLog) =>
  l.eventName === q.event.name &&
  (l.address === undefined || lower(l.address) === lower(q.address)) &&
  Object.entries(q.args ?? {}).every(([k, v]) => lower(l.args[k]) === lower(v));

const HEX = (bytes: number) => new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`);
const ADDRESS = HEX(20);
const HASH = HEX(32);
const INT = /^-?\d{1,78}$/;

/** A stored arg back in getLogs' shape, or undefined when it isn't of `type`. */
function argOf(type: string, v: unknown): unknown {
  if (type === "address") return typeof v === "string" && ADDRESS.test(v) ? v : undefined;
  if (type === "bool") return typeof v === "boolean" ? v : undefined;
  if (/^u?int\d*$/.test(type)) return typeof v === "string" && INT.test(v) ? BigInt(v) : undefined;
  const bytes = /^bytes(\d+)$/.exec(type);
  if (bytes) return typeof v === "string" && HEX(Number(bytes[1])).test(v) ? v : undefined;
  return undefined;
}

const storeKey = (chainId: number | undefined, key: string) => `${chainId ?? 0}:${key}`;

function saveScan(store: LogScanStore, chainId: number | undefined, key: string, q: LogQuery, s: LogScan) {
  const logs = s.logs.map((l) => ({
    a: Object.fromEntries(q.event.inputs.map((i) => [i.name, typeof l.args[i.name!] === "bigint" ? String(l.args[i.name!]) : l.args[i.name!]])),
    t: l.transactionHash,
    b: String(l.blockNumber),
    i: l.logIndex,
    ...(typeof l.blockTimestamp === "bigint" && l.blockTimestamp > 0n && { s: String(l.blockTimestamp) }),
  }));
  store.set(storeKey(chainId, key), JSON.stringify({ from: String(s.from), done: String(s.done), logs }));
}

/** `q`'s scan as `store` keeps it, if it parses as one: every log `q`'s own, in its range, with its event's arg types. */
function loadScan(store: LogScanStore, chainId: number | undefined, key: string, q: LogQuery): LogScan | undefined {
  const k = storeKey(chainId, key);
  let raw: string | null | undefined;
  try {
    raw = store.get(k);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  const bad = () => {
    try {
      store.remove(k);
    } catch {
      // Blocked storage: the scan reads it all again anyway.
    }
    return undefined;
  };
  let e: { from?: unknown; done?: unknown; logs?: unknown };
  try {
    e = JSON.parse(raw);
  } catch {
    return bad();
  }
  if (typeof e !== "object" || e === null || typeof e.from !== "string" || typeof e.done !== "string" || !Array.isArray(e.logs)) return bad();
  if (!INT.test(e.from) || !INT.test(e.done)) return bad();
  const from = BigInt(e.from);
  const done = BigInt(e.done);
  if (done < from) return bad();
  const logs: ScannedLog[] = [];
  for (const x of e.logs as { a?: unknown; t?: unknown; b?: unknown; i?: unknown; s?: unknown }[]) {
    if (typeof x !== "object" || x === null || typeof x.a !== "object" || x.a === null) return bad();
    if (typeof x.t !== "string" || !HASH.test(x.t) || typeof x.b !== "string" || !INT.test(x.b)) return bad();
    if (typeof x.i !== "number" || !Number.isSafeInteger(x.i) || x.i < 0) return bad();
    if (x.s !== undefined && (typeof x.s !== "string" || !/^\d{1,20}$/.test(x.s))) return bad();
    const args: Record<string, unknown> = {};
    for (const input of q.event.inputs) {
      const v = argOf(input.type, (x.a as Record<string, unknown>)[input.name!]);
      if (v === undefined) return bad();
      args[input.name!] = v;
    }
    const l: ScannedLog = {
      address: q.address,
      eventName: q.event.name,
      args,
      transactionHash: x.t as Hex,
      blockNumber: BigInt(x.b),
      logIndex: x.i,
      ...(x.s !== undefined && { blockTimestamp: BigInt(x.s as string) }),
    };
    if (l.blockNumber < from || l.blockNumber > done || !matches(q, l)) return bad();
    logs.push(l);
  }
  return { from, done, logs };
}

/** One getLogs request and the queries (by index) it answers. */
interface Part {
  start: bigint;
  end: bigint;
  of: number[];
  read: () => Promise<ScannedLog[]>;
}

/**
 * Each query's logs from block `from` (or the query's own) to `to`, in block order. A query read before from the same
 * block asks only for what's past its last head, less the chain's reorg margin; a head below that (a chain started
 * over) reads it all again. Those later reads fit in the chain's logListRange, so the queries for one event go as one,
 * with a list of addresses and arg values (the arg-less ones, every event at once), and each log goes back to the
 * queries it matches. A first read asks one address and one value per position, logRange at a time. What a failed read
 * did get is kept, so the retry asks for the rest; the first failure is then thrown. With `store`, scans outlive the
 * page.
 */
export async function scanLogs(
  client: PublicClient,
  queries: readonly LogQuery[],
  from: bigint,
  to: bigint,
  store?: LogScanStore,
): Promise<ScannedLog[][]> {
  const chainId = client.chain?.id;
  const { logRange, logReorgMargin, logListRange } = chainProfile(chainId);
  const scans = scansFor(client);
  const keys = queries.map(queryKey);
  const froms = queries.map((q) => q.from ?? from);
  const kept = queries.map((q, i) => {
    let prior = scans.get(keys[i]!);
    if (!prior && store) {
      prior = loadScan(store, chainId, keys[i]!, q);
      if (prior) scans.set(keys[i]!, prior);
    }
    return prior && prior.from === froms[i] && prior.done <= to ? prior : undefined;
  });
  const starts = kept.map((k, i) => (k ? k.done + 1n : froms[i]!));
  const getLogs = (p: Record<string, unknown>, start: bigint, end: bigint) => () =>
    limitLogs(client, () => client.getLogs({ ...p, fromBlock: start, toBlock: end } as never) as unknown as Promise<ScannedLog[]>);

  const parts: Part[] = [];
  const groups = new Map<string, number[]>();
  queries.forEach((q, i) => {
    const start = starts[i]!;
    if (start > to) return;
    if (to - start < logListRange) {
      const argNames = Object.keys(q.args ?? {}).sort();
      const g = argNames.length ? `${q.event.name}:${argNames.join(",")}` : "";
      groups.set(g, [...(groups.get(g) ?? []), i]);
      return;
    }
    for (let s = start; s <= to; s += logRange) {
      const end = s + logRange - 1n < to ? s + logRange - 1n : to;
      parts.push({ start: s, end, of: [i], read: getLogs({ address: q.address, event: q.event, ...(q.args && { args: q.args }) }, s, end) });
    }
  });
  const one = <T>(xs: T[]) => (xs.length === 1 ? xs[0] : xs);
  const unique = <T>(xs: T[]) => [...new Map(xs.map((x) => [lower(x), x])).values()];
  for (const [g, of] of groups) {
    const start = of.reduce((m, i) => (starts[i]! < m ? starts[i]! : m), to);
    const qs = of.map((i) => queries[i]!);
    const address = one(unique(qs.map((q) => q.address)));
    const events = [...new Map(qs.map((q) => [q.event.name, q.event])).values()];
    const filter = g
      ? { address, event: qs[0]!.event, args: Object.fromEntries(Object.keys(qs[0]!.args!).map((k) => [k, one(unique(qs.map((q) => q.args![k])))])) }
      : { address, ...(events.length === 1 ? { event: events[0] } : { events }) };
    parts.push({ start, end: to, of, read: getLogs(filter, start, to) });
  }

  const settled = await Promise.allSettled(parts.map((p) => p.read()));
  let failure: { reason: unknown } | undefined;
  const out = queries.map((q, i) => {
    const mine = parts.map((p, k) => ({ p, r: settled[k]! })).filter(({ p }) => p.of.includes(i));
    mine.sort((a, b) => (a.p.start < b.p.start ? -1 : 1));
    const logs = [...(kept[i]?.logs ?? [])];
    // The last block read without a gap.
    let reached = starts[i]! - 1n;
    let ok = true;
    for (const { p, r } of mine) {
      if (r.status === "rejected") {
        failure ??= { reason: r.reason };
        ok = false;
        break;
      }
      logs.push(...r.value.filter((l) => l.blockNumber >= starts[i]! && matches(q, l)));
      reached = p.end;
    }
    const head = to - logReorgMargin;
    const done = reached < head ? reached : head;
    if (done >= froms[i]! && done > (kept[i]?.done ?? froms[i]! - 1n)) {
      const scan = { from: froms[i]!, done, logs: logs.filter((l) => l.blockNumber <= done) };
      scans.set(keys[i]!, scan);
      if (store) {
        try {
          saveScan(store, chainId, keys[i]!, q, scan);
        } catch {
          // Storage full or blocked: the scan is still kept for this page.
        }
      }
    }
    return ok ? logs : [];
  });
  if (failure) throw failure.reason;
  return out;
}
