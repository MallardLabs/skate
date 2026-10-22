import { forgetRpcFailures } from './http';

// Two-level read-through cache:
//   L1: isolate memory. Holds SETTLED values only, shared by every request the isolate serves.
//   L2: Cache API (caches.default), shared by isolates in the same colo. No binding needed. It is a no-op in
//       some environments (dashboard previews, Access-fronted workers), which is why L1 exists too.
// Failures are kept only with `failSeconds`, in isolate memory: for that long the error is rethrown without loading,
// so an upstream outage costs one call per window, not one per request.
//
// In-flight loads are deduped per request (keyed by its ExecutionContext), never across requests. A Workers promise is
// tied to the request that created it: if that request is canceled (client gave up), its subrequests and timers are
// dropped and the promise never settles. Sharing it across requests used to hang every later /v1/funding call in the
// isolate forever (the cron trigger keeps the isolate warm, so it never recovered).

interface Entry<T> {
  expiresAt: number;
  value: T;
}

type Inflight = Map<string, Promise<Entry<unknown>>>;

const memory = new Map<string, Entry<unknown>>();
/** Requests' in-flight loads. Collected with the request's ExecutionContext. */
const scopedInflight = new WeakMap<object, Inflight>();
/** Callers without a request context (unit tests, the browser client, which have no per-request I/O binding). */
const globalInflight: Inflight = new Map();
const EDGE_ORIGIN = 'https://skate-worker.internal/cache/';

export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CacheOptions {
  /** Also persist to the Cache API (L2). Off for large/raw bulk payloads that only need in-flight dedupe. */
  edge?: boolean;
  /** The current request's context. Inside the Worker always pass it: it scopes in-flight dedupe to this request. */
  ctx?: WaitUntil;
  /**
   * Stale-while-revalidate: for this long past its TTL, keep answering with the last value at once while a background
   * load (on `ctx.waitUntil`) refreshes it, so no caller waits on slow upstreams once a value exists. Needs `ctx`.
   */
  staleSeconds?: number;
  /**
   * Remember a failed load this long (per isolate) and rethrow its error instead of loading again. A usable stale value
   * is still served first, and its background refresh waits out the same window.
   */
  failSeconds?: number;
}

/** Keys with a background refresh running, and when it started (a refresh older than this is presumed lost). */
const refreshing = new Map<string, number>();
const REFRESH_TIMEOUT_MS = 30_000;

/** Failed loads of keys cached with `failSeconds`: the error, and until when it stands in for a load. */
const failures = new Map<string, { until: number; error: unknown }>();

function recentFailure(key: string): { error: unknown } | null {
  const f = failures.get(key);
  if (!f) return null;
  if (f.until > Date.now()) return f;
  failures.delete(key);
  return null;
}

function inflightFor(ctx: WaitUntil | undefined): Inflight {
  if (!ctx) return globalInflight;
  let map = scopedInflight.get(ctx);
  if (!map) scopedInflight.set(ctx, (map = new Map()));
  return map;
}

export async function cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>, opts: CacheOptions = {}): Promise<T> {
  const staleMs = opts.ctx ? (opts.staleSeconds ?? 0) * 1000 : 0;
  const usable = (e: Entry<unknown> | null | undefined): e is Entry<T> => !!e && e.expiresAt + staleMs > Date.now();
  const hit = memory.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value as T;

  const useEdge = opts.edge !== false && edgeCache() !== null;
  const fresh = async (): Promise<Entry<T>> => {
    let value: T;
    try {
      value = await load();
    } catch (error) {
      if (opts.failSeconds) failures.set(key, { until: Date.now() + opts.failSeconds * 1000, error });
      throw error;
    }
    failures.delete(key);
    const entry: Entry<T> = { value, expiresAt: Date.now() + ttlSeconds * 1000 };
    memory.set(key, entry);
    if (useEdge) {
      // L2 keeps it through the stale window too.
      const put = edgePut(key, entry, ttlSeconds + staleMs / 1000);
      if (opts.ctx) opts.ctx.waitUntil(put);
      else await put;
    }
    return entry;
  };
  const revalidate = () => {
    const started = refreshing.get(key);
    if (started !== undefined && Date.now() - started < REFRESH_TIMEOUT_MS) return;
    if (recentFailure(key)) return;
    refreshing.set(key, Date.now());
    opts.ctx!.waitUntil(
      fresh()
        .catch(() => undefined) // keep serving the stale value; the next caller tries again
        .finally(() => refreshing.delete(key)),
    );
  };
  if (usable(hit)) {
    revalidate();
    return hit.value;
  }

  const inflight = inflightFor(opts.ctx);
  const existing = inflight.get(key);
  if (existing) return ((await existing) as Entry<T>).value;

  const pending = (async (): Promise<Entry<T>> => {
    if (useEdge) {
      const edgeHit = await edgeGet<T>(key);
      if (edgeHit && edgeHit.expiresAt > Date.now()) return edgeHit;
      if (usable(edgeHit)) {
        revalidate();
        return edgeHit;
      }
    }
    const failed = recentFailure(key);
    if (failed) throw failed.error;
    return fresh();
  })();

  inflight.set(key, pending);
  try {
    const entry = await pending;
    memory.set(key, entry);
    return entry.value;
  } finally {
    if (inflight.get(key) === pending) inflight.delete(key);
  }
}

/** Write a value directly (used for the keeper's last-run summary). */
export async function cachePut<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  const entry: Entry<T> = { value, expiresAt: Date.now() + ttlSeconds * 1000 };
  memory.set(key, entry);
  if (edgeCache()) await edgePut(key, entry, ttlSeconds);
}

/** Read a value without loading. Prefers L1, falls back to L2. */
export async function cacheGet<T>(key: string): Promise<T | null> {
  const local = memory.get(key);
  if (local && local.expiresAt > Date.now()) return local.value as T;
  const hit = edgeCache() ? await edgeGet<T>(key) : null;
  return hit && hit.expiresAt > Date.now() ? hit.value : null;
}

export function clearMemoryCache(): void {
  forgetRpcFailures();
  memory.clear();
  globalInflight.clear();
  failures.clear();
  refreshing.clear();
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
