// Keeper state that must outlive a run (cursors, retries, the sequencer pause). KV when KEEPER is bound; otherwise the
// best-effort cache (isolate memory + Cache API), which can forget between runs.
import { cacheGet, cachePut } from './cache';
import type { Env } from './env';

export interface KeeperStore {
  /** True when backed by KV (durable), false on the cache fallback. */
  durable: boolean;
  get<T>(key: string): Promise<T | null>;
  /** JSON value; kept `ttlSeconds` (default a week). */
  put<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

const DEFAULT_TTL_S = 7 * 86_400;
/** KV refuses an expirationTtl under a minute. */
const MIN_KV_TTL_S = 60;

export function keeperStore(env: Pick<Env, 'KEEPER'>): KeeperStore {
  const kv = env.KEEPER;
  if (!kv) {
    return {
      durable: false,
      get: (key) => cacheGet(key),
      put: (key, value, ttl = DEFAULT_TTL_S) => cachePut(key, value, ttl),
      // A null entry reads back as missing.
      delete: (key) => cachePut(key, null, 1),
    };
  }
  return {
    durable: true,
    async get<T>(key: string) {
      const raw = await kv.get(key);
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },
    async put(key, value, ttl = DEFAULT_TTL_S) {
      await kv.put(key, JSON.stringify(value), { expirationTtl: Math.max(MIN_KV_TTL_S, ttl) });
    },
    delete: (key) => kv.delete(key),
  };
}

/**
 * Where a rotating scan starts this run: the saved cursor if it is still inside `total`, else 0. Rotating the start
 * means entries that eat the budget every run can't keep the ones after them from ever being reached.
 */
export function rotateStart(saved: number | null, total: number): number {
  return saved !== null && Number.isInteger(saved) && saved > 0 && saved < total ? saved : 0;
}

/** Every page once, starting at `start` and wrapping around. */
export function pageOrder(start: number, pages: number): number[] {
  return Array.from({ length: pages }, (_, i) => (start + i) % pages);
}

/**
 * Where the next run starts: the page it stopped on, so it picks up there; after a full pass, one page on, so the start
 * keeps moving. A run that stopped on the page it started on moves one on when that page failed (else one page that
 * can't be read would hold the rotation there), but stays when it never got to read it (`unreached`: the budget was
 * spent before the rotation began), so no page is passed over unread.
 */
export function nextStart(start: number, stoppedAt: number | null, pages: number, unreached = false): number {
  if (pages <= 0) return 0;
  if (stoppedAt === null) return (start + 1) % pages;
  if (stoppedAt === start) return unreached ? start : (start + 1) % pages;
  return stoppedAt;
}

/**
 * Where the next run starts when the cursor is an entry, not a page: the entry the budget ran out on, unless that was
 * the one it started on and the run got to it (it failed, or ate the whole budget), then the one after. One the run
 * never got to (`unreached`: other entries' work spent the budget first) stays the start, so it isn't passed over.
 * After a full pass every entry was reached, so the start stays (and isn't written again).
 */
export function nextEntry(start: number, stoppedAt: number | null, total: number, unreached = false): number {
  if (total <= 0) return 0;
  if (stoppedAt === null) return start;
  return stoppedAt === start && !unreached ? (start + 1) % total : stoppedAt;
}
