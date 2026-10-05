// Two-level read-through cache:
//   L1: isolate memory. Also dedupes concurrent loads (e.g. three assets sharing one bulk venue call).
//   L2: Cache API (caches.default), shared by isolates in the same colo. No binding needed. It is a no-op in
//       some environments (dashboard previews, Access-fronted workers), which is why L1 exists too.
// Failures are never cached.

interface Entry<T> {
  expiresAt: number;
  value: T;
}

const memory = new Map<string, Promise<Entry<unknown>>>();
const EDGE_ORIGIN = 'https://skate-worker.internal/cache/';

export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CacheOptions {
  /** Also persist to the Cache API (L2). Off for large/raw bulk payloads that only need in-flight dedupe. */
  edge?: boolean;
  ctx?: WaitUntil;
}

export async function cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>, opts: CacheOptions = {}): Promise<T> {
  for (;;) {
    const existing = memory.get(key);
    if (!existing) break;
    const entry = await existing.catch(() => null);
    if (memory.get(key) !== existing) continue; // replaced while we waited
    if (entry && entry.expiresAt > Date.now()) return entry.value as T;
    memory.delete(key);
    break;
  }

  const useEdge = opts.edge !== false && edgeCache() !== null;
  const pending = (async (): Promise<Entry<T>> => {
    if (useEdge) {
      const hit = await edgeGet<T>(key);
      if (hit && hit.expiresAt > Date.now()) return hit;
    }
    const entry: Entry<T> = { value: await load(), expiresAt: Date.now() + ttlSeconds * 1000 };
    if (useEdge) {
      const put = edgePut(key, entry, ttlSeconds);
      if (opts.ctx) opts.ctx.waitUntil(put);
      else await put;
    }
    return entry;
  })();

  memory.set(key, pending);
  pending.catch(() => {
    if (memory.get(key) === pending) memory.delete(key);
  });
  return (await pending).value;
}

/** Write a value directly (used for the keeper's last-run summary). */
export async function cachePut<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  const entry: Entry<T> = { value, expiresAt: Date.now() + ttlSeconds * 1000 };
  memory.set(key, Promise.resolve(entry));
  if (edgeCache()) await edgePut(key, entry, ttlSeconds);
}

/** Read a value without loading. Prefers L1, falls back to L2. */
export async function cacheGet<T>(key: string): Promise<T | null> {
  const local = await memory.get(key)?.catch(() => null);
  if (local && local.expiresAt > Date.now()) return local.value as T;
  const hit = edgeCache() ? await edgeGet<T>(key) : null;
  return hit && hit.expiresAt > Date.now() ? hit.value : null;
}

export function clearMemoryCache(): void {
  memory.clear();
}

function edgeCache(): Cache | null {
  // `caches.default` is Workers-specific; absent under Node (unit tests).
  return typeof caches !== 'undefined' && 'default' in caches ? (caches as unknown as { default: Cache }).default : null;
}

async function edgeGet<T>(key: string): Promise<Entry<T> | null> {
  try {
    const res = await edgeCache()!.match(EDGE_ORIGIN + encodeURIComponent(key));
    return res ? ((await res.json()) as Entry<T>) : null;
  } catch {
    return null;
  }
}

async function edgePut<T>(key: string, entry: Entry<T>, ttlSeconds: number): Promise<void> {
  try {
    await edgeCache()!.put(
      EDGE_ORIGIN + encodeURIComponent(key),
      new Response(JSON.stringify(entry), {
        headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ttlSeconds}` },
      }),
    );
  } catch {
    // Best effort: L1 still holds the value.
  }
}
