// KV layout, all in the ALERTS namespace:
//   link:<token>       LinkRequest. One-time (deleted when used), expires after LINK_TTL_S.
//   sub:<chatId>       Subscription, mirrored in the key's metadata so one list() call reads every subscription.
//   rl:<ip>:<window>   Link requests from one IP in a rate-limit window; expires with the window.
//   nonce:<id>         A spent server nonce (nonce.ts); expires with it.
// Writes happen only on link, start/stop, and when a position crosses its threshold, so KV usage stays small.
import { getAddress, isAddress, type Address } from 'viem';
import type { AlertThreshold } from '../types';
import { isThreshold, LINK_RATE_LIMIT, LINK_RATE_WINDOW_S, LINK_TTL_S } from './config';

export type AlertsKv = Pick<KVNamespace, 'get' | 'put' | 'delete' | 'list'>;

export interface LinkRequest {
  address: Address;
  threshold: AlertThreshold;
}

export interface Subscription extends LinkRequest {
  /** Telegram chat to message (negative for groups). */
  chatId: number;
  /** Markets whose position is below the threshold, and when the subscriber was last alerted about it (unix ms). */
  below: Record<string, number>;
}

/** newToken's output: 24 random bytes in base64url. */
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
/** KV metadata is capped at 1024 bytes; a larger subscription is stored without it and read back with get(). */
const MAX_METADATA_BYTES = 1000;

/** 32 characters, all valid in a t.me `start` parameter (up to 64 of A-Z, a-z, 0-9, _ and -). */
export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_');
}

export async function createLink(kv: AlertsKv, req: LinkRequest, nowMs: number): Promise<{ token: string; expiresAt: number }> {
  const token = newToken();
  await kv.put(`link:${token}`, JSON.stringify(req), { expirationTtl: LINK_TTL_S });
  return { token, expiresAt: nowMs + LINK_TTL_S * 1000 };
}

/**
 * The link behind `token`, once: it is deleted on use. Null for unknown, expired, used or malformed tokens.
 * Best-effort single use: KV has no compare-and-set, so two /start messages racing within KV's propagation delay can
 * both read the link before either deletes it. Strict single use would need a Durable Object; it isn't worth one here,
 * as a token is a 24-byte secret only the wallet that signed for it gets, and its holder could ask for more links anyway.
 */
export async function consumeLink(kv: AlertsKv, token: string): Promise<LinkRequest | null> {
  if (!TOKEN_RE.test(token)) return null;
  const key = `link:${token}`;
  const raw = await kv.get(key);
  if (raw === null) return null;
  await kv.delete(key);
  return toLink(parse(raw));
}

/**
 * Marks a server nonce spent; false when it already was. Best effort like consumeLink: two requests racing within KV's
 * propagation delay can both spend it. Kept until the nonce expires (KV's minimum TTL is 60 s).
 */
export async function spendNonce(kv: AlertsKv, id: string, ttlS: number): Promise<boolean> {
  const key = `nonce:${id}`;
  if ((await kv.get(key)) !== null) return false;
  await kv.put(key, '1', { expirationTtl: Math.max(60, Math.ceil(ttlS)) });
  return true;
}

const subKey = (chatId: number) => `sub:${chatId}`;

export async function putSubscription(kv: AlertsKv, sub: Subscription): Promise<void> {
  const value = JSON.stringify(sub);
  await kv.put(subKey(sub.chatId), value, value.length <= MAX_METADATA_BYTES ? { metadata: sub } : {});
}

export async function getSubscription(kv: AlertsKv, chatId: number): Promise<Subscription | null> {
  const raw = await kv.get(subKey(chatId));
  return raw === null ? null : toSubscription(parse(raw));
}

export async function deleteSubscription(kv: AlertsKv, chatId: number): Promise<void> {
  await kv.delete(subKey(chatId));
}

/** Every subscription: one list() call per 1000, reading each from its metadata. */
export async function listSubscriptions(kv: AlertsKv): Promise<Subscription[]> {
  const subs: Subscription[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list<Subscription>({ prefix: 'sub:', ...(cursor && { cursor }) });
    for (const key of page.keys) {
      const sub = key.metadata ? toSubscription(key.metadata) : await getSubscription(kv, Number(key.name.slice(4)));
      if (sub) subs.push(sub);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return subs;
}

/**
 * Counts a link request from `ip` and reports whether it is over LINK_RATE_LIMIT for the current window. Approximate
 * (KV is eventually consistent across locations), which is enough to keep casual abuse off the link endpoint.
 */
export async function overRateLimit(kv: AlertsKv, ip: string, nowMs: number): Promise<boolean> {
  const key = `rl:${ip}:${Math.floor(nowMs / 1000 / LINK_RATE_WINDOW_S)}`;
  const count = Number((await kv.get(key)) ?? 0);
  if (count >= LINK_RATE_LIMIT) return true;
  try {
    await kv.put(key, String(count + 1), { expirationTtl: 2 * LINK_RATE_WINDOW_S });
  } catch {
    return true; // KV refuses more than one write per second to a key: a burst from one IP.
  }
  return false;
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function toLink(v: unknown): LinkRequest | null {
  const o = v as Partial<LinkRequest> | null;
  if (!o || typeof o.address !== 'string' || !isAddress(o.address) || !isThreshold(o.threshold)) return null;
  return { address: getAddress(o.address), threshold: o.threshold };
}

function toSubscription(v: unknown): Subscription | null {
  const link = toLink(v);
  const o = v as Partial<Subscription>;
  if (!link || typeof o.chatId !== 'number') return null;
  const below = o.below && typeof o.below === 'object' ? o.below : {};
  return { ...link, chatId: o.chatId, below };
}
