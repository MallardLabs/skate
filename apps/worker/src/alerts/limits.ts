// Limits on the alerts' public routes, applied before anything that costs a KV operation or an RPC call: a capped body
// read, and a per-IP rate limit that uses no KV.
import type { Env } from '../env';
import { LINK_RATE_LIMIT, LINK_RATE_WINDOW_S } from './config';

/** Cloudflare's Workers Rate Limiting binding (`ratelimits` in wrangler.jsonc), bound as ALERTS_LIMITER. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * Requests per key in the current window, in this isolate, for when ALERTS_LIMITER isn't bound. Kept in the order keys
 * were last seen, oldest first, and at most MAX_KEYS: when full, the key quiet longest is let go, never one still
 * trying, so filling the map can't restart the count of a client at its limit.
 */
const isolate = new Map<string, { window: number; count: number }>();
const MAX_KEYS = 10_000;

/**
 * Who a request counts against: its CF-Connecting-IP, which Cloudflare's edge sets to the address that connected (a
 * client can't choose it), with an IPv6 address cut to its /64, the block one connection usually holds. "unknown", one
 * client for all, when the header is missing or isn't an IP: only off the edge (wrangler dev, tests).
 */
export function clientKey(request: Request): string {
  const ip = request.headers.get('cf-connecting-ip')?.trim() ?? '';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
  return ipv6Block(ip) ?? 'unknown';
}

/** An IPv6 address's /64 ("2001:db8:1:2::/64"), or the IPv4 address in an IPv4-mapped one; null for anything else. */
function ipv6Block(ip: string): string | null {
  if (ip.length > 45 || !ip.includes(':')) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parts = (s: string) => (s ? s.split(':') : []);
  const [head, tail] = [parts(halves[0]!), parts(halves[1] ?? '')];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * Whether a request under `key` (e.g. "link:<ip>") is within the limit. Uses the ALERTS_LIMITER binding when bound
 * (unless `isolateOnly`: the binding has one limit, set for signed requests); otherwise `limit` (LINK_RATE_LIMIT) per
 * LINK_RATE_WINDOW_S in this isolate, which is approximate (each isolate counts alone) but costs nothing.
 */
export async function withinLimit(
  env: Env,
  key: string,
  nowMs = Date.now(),
  opts: { limit?: number; isolateOnly?: boolean } = {},
): Promise<boolean> {
  const binding = (env as Env & { ALERTS_LIMITER?: RateLimiter }).ALERTS_LIMITER;
  if (binding && !opts.isolateOnly) {
    try {
      return (await binding.limit({ key })).success;
    } catch {
      // The binding failed: count in this isolate instead.
    }
  }
  const window = Math.floor(nowMs / 1000 / LINK_RATE_WINDOW_S);
  const e = isolate.get(key);
  const count = e?.window === window ? e.count : 0;
  const over = count >= (opts.limit ?? LINK_RATE_LIMIT);
  // Moved to the end as the latest seen, refused or not; then the oldest goes if this key made one too many.
  isolate.delete(key);
  isolate.set(key, { window, count: over ? count : count + 1 });
  if (isolate.size > MAX_KEYS) isolate.delete(isolate.keys().next().value!);
  return !over;
}

/** Whether ALERTS_LIMITER is bound (then the KV counter after verification is skipped). */
export const hasRateLimiter = (env: Env) => !!(env as Env & { ALERTS_LIMITER?: RateLimiter }).ALERTS_LIMITER;

export function resetIsolateLimits(): void {
  isolate.clear();
}

export type JsonBody = { ok: true; value: unknown } | { ok: false; status: 411 | 413; error: string };

/**
 * The body as JSON (null when it isn't JSON), read at most `maxBytes` deep: a larger Content-Length is refused before
 * the body is touched, and a body that runs past the cap anyway is cut off. `needLength` refuses a body without a
 * Content-Length (browsers always send one).
 */
export async function readJsonBody(request: Request, maxBytes: number, opts: { needLength?: boolean } = {}): Promise<JsonBody> {
  const tooLarge = { ok: false, status: 413, error: 'Request too large' } as const;
  const length = request.headers.get('content-length');
  if (length === null && opts.needLength) {
    await request.body?.cancel().catch(() => undefined);
    return { ok: false, status: 411, error: 'Content-Length required' };
  }
  if (length !== null && (!/^\d{1,9}$/.test(length) || Number(length) > maxBytes)) {
    await request.body?.cancel().catch(() => undefined);
    return tooLarge;
  }
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, value: null };
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return tooLarge;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: true, value: null };
  }
}
