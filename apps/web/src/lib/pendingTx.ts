import { useCallback, useSyncExternalStore } from "react";
import type { Address, Hash } from "viem";

/**
 * Transactions this browser sent and hasn't seen a receipt for, per wallet and chain, so a reload (or the app opened
 * again a moment later) can still show them pending and say when they land. Only what's needed to ask the chain again:
 * a stored hash is only ever used for a receipt read and an explorer link.
 */
export interface PendingTx {
  chainId: number;
  user: Address;
  hash: Hash;
  /** What the job does, e.g. "Open 2× cbBTC". */
  label: string;
  /** When it was sent (ms). */
  at: number;
  /** An earlier step of its job (an approval): the job itself still has to be started again. */
  rest: boolean;
}

const PREFIX = "skate9:pending:";
/** Past this with no receipt, it was dropped or replaced at its nonce: forgotten rather than shown pending forever. */
export const PENDING_MAX_AGE_MS = 30 * 60_000;
const MAX_ENTRIES = 8;
const MAX_LABEL = 60;

const keyFor = (chainId: number, user: string) => `${PREFIX}${chainId}:${user.toLowerCase()}`;

const isHash = (v: unknown): v is Hash => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const isAddress = (v: unknown): v is Address => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

/** `v` if it's an entry for this wallet and chain, recent, and of the shape the page renders. */
function valid(v: unknown, chainId: number, user: string, now: number): PendingTx | null {
  if (typeof v !== "object" || v === null) return null;
  const e = v as Record<string, unknown>;
  if (e.chainId !== chainId || !isAddress(e.user) || e.user.toLowerCase() !== user.toLowerCase()) return null;
  if (!isHash(e.hash) || typeof e.label !== "string" || !e.label.trim() || e.label.length > MAX_LABEL) return null;
  if (typeof e.at !== "number" || !Number.isFinite(e.at) || e.at > now + 60_000 || now - e.at > PENDING_MAX_AGE_MS) return null;
  if (typeof e.rest !== "boolean") return null;
  return { chainId, user: e.user, hash: e.hash, label: e.label, at: e.at, rest: e.rest };
}

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

/**
 * The pending transactions remembered for `user` on `chainId`. Anything on this origin can write localStorage: an entry
 * of the wrong shape, another wallet's or chain's, or too old is dropped, never handed to the page (2026-10-29 final
 * F-08).
 */
export function readPending(chainId: number, user: string, now = Date.now()): PendingTx[] {
  const key = keyFor(chainId, user);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const list = Array.isArray(parsed) ? parsed : [];
    const kept = list.map((v) => valid(v, chainId, user, now)).filter((x): x is PendingTx => x !== null);
    if (kept.length !== list.length || !Array.isArray(parsed)) {
      if (kept.length) localStorage.setItem(key, JSON.stringify(kept));
      else localStorage.removeItem(key);
    }
    return kept;
  } catch {
    return [];
  }
}

function write(chainId: number, user: string, list: PendingTx[]) {
  try {
    if (list.length) localStorage.setItem(keyFor(chainId, user), JSON.stringify(list.slice(-MAX_ENTRIES)));
    else localStorage.removeItem(keyFor(chainId, user));
  } catch {
    // Storage full or blocked: the page in front of the user still shows it.
  }
  changed();
}

/** Remembers a transaction just sent. */
export function addPending(tx: Omit<PendingTx, "at" | "label"> & { label: string; at?: number }) {
  const entry = { ...tx, label: tx.label.slice(0, MAX_LABEL), at: tx.at ?? Date.now() };
  const list = readPending(tx.chainId, tx.user).filter((x) => x.hash.toLowerCase() !== tx.hash.toLowerCase());
  write(tx.chainId, tx.user, [...list, entry]);
}

/** Forgets `hash`: its receipt arrived (success or revert), or it was replaced. */
export function removePending(chainId: number, user: string, hash: string) {
  const list = readPending(chainId, user);
  const left = list.filter((x) => x.hash.toLowerCase() !== hash.toLowerCase());
  if (left.length !== list.length) write(chainId, user, left);
}

/**
 * Hashes a transaction runner on this page is showing right now (TxView's steps): the island leaves those to it. Once
 * that view goes away (another page, the card closed), the island picks them up.
 */
const live = new Set<string>();
export function setLive(hash: string, on: boolean) {
  if (on) live.add(hash.toLowerCase());
  else live.delete(hash.toLowerCase());
  changed();
}
export const isLive = (hash: string) => live.has(hash.toLowerCase());

let version = 0;
listeners.add(() => version++);
function subscribe(f: () => void) {
  listeners.add(f);
  // Another tab sent or settled one.
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key.startsWith(PREFIX)) {
      version++;
      f();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(f);
    window.removeEventListener("storage", onStorage);
  };
}

/** A number that changes whenever the remembered transactions (or the live set) may have. */
export function usePendingVersion(): number {
  return useSyncExternalStore(
    subscribe,
    useCallback(() => version, []),
    () => 0,
  );
}
