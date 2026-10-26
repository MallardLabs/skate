// In-memory stand-in for the parts of a KV namespace the alerts use (get/put/delete/list with TTL and metadata).

interface Entry {
  value: string;
  metadata?: unknown;
  expiresAt?: number;
}

export interface FakeKv {
  store: Map<string, Entry>;
  /** Operation log, e.g. 'get link:abc'. */
  ops: string[];
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number; metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list(opts?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    /** `expiration` is unix seconds, as KV lists it, for keys put with a TTL. */
    keys: { name: string; metadata?: unknown; expiration?: number }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export function fakeKv(clock: () => number = Date.now): FakeKv {
  const store = new Map<string, Entry>();
  const ops: string[] = [];
  const live = (key: string): Entry | undefined => {
    const e = store.get(key);
    if (e?.expiresAt !== undefined && e.expiresAt <= clock()) {
      store.delete(key);
      return undefined;
    }
    return e;
  };
  return {
    store,
    ops,
    async get(key) {
      ops.push(`get ${key}`);
      return live(key)?.value ?? null;
    },
    async put(key, value, opts = {}) {
      ops.push(`put ${key}`);
      store.set(key, {
        value,
        // Real KV stores metadata as JSON.
        ...(opts.metadata !== undefined && { metadata: JSON.parse(JSON.stringify(opts.metadata)) }),
        ...(opts.expirationTtl && { expiresAt: clock() + opts.expirationTtl * 1000 }),
      });
    },
    async delete(key) {
      ops.push(`delete ${key}`);
      store.delete(key);
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      ops.push(`list ${prefix}`);
      const names = [...store.keys()].filter((k) => k.startsWith(prefix) && live(k)).sort();
      const start = cursor ? Number(cursor) : 0;
      const done = start + limit >= names.length;
      return {
        keys: names.slice(start, start + limit).map((name) => {
          const e = store.get(name)!;
          return { name, metadata: e.metadata, ...(e.expiresAt !== undefined && { expiration: Math.floor(e.expiresAt / 1000) }) };
        }),
        list_complete: done,
        ...(!done && { cursor: String(start + limit) }),
      };
    },
  };
}

export const asKv = (kv: FakeKv) => kv as unknown as KVNamespace;
