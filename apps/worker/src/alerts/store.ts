// KV layout, all in the ALERTS namespace:
//   link:<token>       LinkRequest and when it was asked for (metadata: its address), then { used: true } once /start
//                      spends it; expires after LINK_TTL_S either way.
//   sub:<chatId>       Subscription, mirrored in the key's metadata so one list() call reads every subscription.
//                      Expires SUB_TTL_S after its last write: every activity rewrites it (putSubscription).
//   unlinked:<address> When the wallet last turned its alerts off (unix ms); expires after CHANGE_TTL_S.
//   level:<address>    The wallet's last level change, { threshold, at }; expires after CHANGE_TTL_S.
//   rl:<ip>:<window>   Link requests from one IP in a rate-limit window; expires with the window.
//   nonce:<id>         A spent server nonce (nonce.ts); expires with it.
//   run:v1             RunState: where the next cron run starts, and any pause Telegram asked for.
// unlinkAddress and setThresholdOf find a wallet's chats with list(), which can miss a key written in the last minute
// or so; their unlinked: and level: records let /start and the cron apply the change to what it missed (applyChanges).
// Writes happen only on link, start/stop, signed changes, when a position crosses its threshold, once a cycle to renew a
// subscription near its end, and on /status at most once a day per chat, so KV usage stays small. The cron reads a
// subscription back before each of its writes (stillStored), so it never writes one back over a change it didn't see.
import { getAddress, isAddress, isAddressEqual, type Address } from 'viem';
import type { AlertThreshold } from '../types';
import { CHANGE_TTL_S, isThreshold, LINK_RATE_LIMIT, LINK_RATE_WINDOW_S, LINK_TTL_S, SUB_TTL_S } from './config';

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
  /**
   * Move nudges sent (rules.ts checkSubscription), when (unix ms): `closing:<market>` while that market stays delisted,
   * `cheaper:<market>` for a week. Absent: none.
   */
  moved?: Record<string, number>;
  /** Sends in a row that failed (not blocked or gone), and when the next may be tried (unix ms). Absent after a success. */
  fails?: number;
  retryAt?: number;
  /** When it was last written, which renewed its TTL (unix ms). Absent on one stored before this was kept. */
  touchedAt?: number;
  /** When the wallet asked for the link it came from (unix ms). Absent on one stored before this was kept. */
  linkedAt?: number;
}

/** A subscription as listed: with when its key expires (unix ms), absent for one stored before keys had a TTL. */
export type ListedSubscription = Subscription & { expiresAt?: number };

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
  const link = { address: req.address, threshold: req.threshold, createdAt: nowMs };
  await kv.put(`link:${token}`, JSON.stringify(link), { expirationTtl: LINK_TTL_S, metadata: { address: req.address } });
  return { token, expiresAt: nowMs + LINK_TTL_S * 1000 };
}

/**
 * The link behind `token`, once: it is marked used (so linkState can report it) and refused after. Null for unknown,
 * expired, used or malformed tokens. Best-effort single use: KV has no compare-and-set, so two /start messages racing
 * within KV's propagation delay can both read the link before either marks it. Strict single use would need a Durable
 * Object; it isn't worth one here, as a token is a 24-byte secret only the wallet that signed for it gets, and its
 * holder could ask for more links anyway.
 */
export async function consumeLink(kv: AlertsKv, token: string): Promise<(LinkRequest & { createdAt?: number }) | null> {
  if (!TOKEN_RE.test(token)) return null;
  const key = `link:${token}`;
  const raw = await kv.get(key);
  if (raw === null) return null;
  const value = parse(raw);
  const link = toLink(value);
  if (!link) return null;
  await kv.put(key, JSON.stringify({ used: true }), { expirationTtl: LINK_TTL_S });
  const createdAt = (value as { createdAt?: unknown }).createdAt;
  return { ...link, ...(typeof createdAt === 'number' && { createdAt }) };
}

/** Whether a link is waiting for Start, was used, or is unknown or expired (for the web's "Press Start" hint). */
export async function linkState(kv: AlertsKv, token: string): Promise<'pending' | 'linked' | 'expired'> {
  if (!TOKEN_RE.test(token)) return 'expired';
  const raw = await kv.get(`link:${token}`);
  if (raw === null) return 'expired';
  return (parse(raw) as { used?: unknown } | null)?.used === true ? 'linked' : 'pending';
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

/** Stores a subscription for SUB_TTL_S from now: every write is activity that renews it. */
export async function putSubscription(kv: AlertsKv, sub: Subscription, nowMs = Date.now()): Promise<void> {
  const stored: Subscription = {
    address: sub.address,
    threshold: sub.threshold,
    chatId: sub.chatId,
    below: sub.below,
    ...(sub.moved && Object.keys(sub.moved).length > 0 && { moved: sub.moved }),
    ...(sub.fails && { fails: sub.fails, retryAt: sub.retryAt }),
    touchedAt: nowMs,
    ...(sub.linkedAt !== undefined && { linkedAt: sub.linkedAt }),
  };
  const value = JSON.stringify(stored);
  await kv.put(subKey(sub.chatId), value, {
    expirationTtl: SUB_TTL_S,
    ...(value.length <= MAX_METADATA_BYTES && { metadata: stored }),
  });
}

export async function getSubscription(kv: AlertsKv, chatId: number): Promise<Subscription | null> {
  const raw = await kv.get(subKey(chatId));
  return raw === null ? null : toSubscription(parse(raw));
}

export async function deleteSubscription(kv: AlertsKv, chatId: number): Promise<void> {
  await kv.delete(subKey(chatId));
}

/**
 * Whether `listed` is still what's stored for its chat: the same wallet, level, link and alert state (a newer TTL
 * aside). False once a /stop, a removal or an unlink deleted it, or a level change or another link rewrote it. The cron
 * checks before it sends and before it writes, so a change made while it read the chain isn't undone. One KV read.
 * Best effort, like consumeLink: KV has no compare-and-set, so a change between this read and the write after it, or
 * one made elsewhere that KV hasn't shown here yet (about a minute at most), can still be written over.
 */
export async function stillStored(kv: AlertsKv, listed: Subscription): Promise<boolean> {
  const sub = await getSubscription(kv, listed.chatId);
  if (!sub) return false;
  const same = (a: Record<string, number>, b: Record<string, number>) =>
    Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);
  return (
    sub.address === listed.address &&
    sub.threshold === listed.threshold &&
    sub.linkedAt === listed.linkedAt &&
    sub.fails === listed.fails &&
    sub.retryAt === listed.retryAt &&
    same(sub.below, listed.below) &&
    same(sub.moved ?? {}, listed.moved ?? {})
  );
}

/** A group became a supergroup: its subscription follows it to the new chat id. */
export async function moveSubscription(kv: AlertsKv, from: number, to: number): Promise<boolean> {
  const sub = await getSubscription(kv, from);
  if (!sub) return false;
  await putSubscription(kv, { ...sub, chatId: to });
  await deleteSubscription(kv, from);
  return true;
}

/** Every subscription: one list() call per 1000, reading each from its metadata. */
export async function listSubscriptions(kv: AlertsKv): Promise<ListedSubscription[]> {
  const subs: ListedSubscription[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list<Subscription>({ prefix: 'sub:', ...(cursor && { cursor }) });
    for (const key of page.keys) {
      const sub = key.metadata ? toSubscription(key.metadata) : await getSubscription(kv, Number(key.name.slice(4)));
      if (sub) subs.push({ ...sub, ...(key.expiration !== undefined && { expiresAt: key.expiration * 1000 }) });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return subs;
}

const unlinkedKey = (address: Address) => `unlinked:${address}`;
const levelKey = (address: Address) => `level:${address}`;

/**
 * Ends every chat's alerts for `address`, and its links still waiting for Start. How many chats it found to remove;
 * one its list() missed is removed by applyChanges.
 */
export async function unlinkAddress(kv: AlertsKv, address: Address, nowMs = Date.now()): Promise<number> {
  // Backs up the list below; a refused write (a repeat within the second, say) mustn't fail the request.
  await kv.put(unlinkedKey(address), String(nowMs), { expirationTtl: CHANGE_TTL_S }).catch(() => undefined);
  const subs = (await listSubscriptions(kv)).filter((s) => isAddressEqual(s.address, address));
  await Promise.all(subs.map((s) => deleteSubscription(kv, s.chatId)));
  let cursor: string | undefined;
  do {
    const page = await kv.list<{ address?: string }>({ prefix: 'link:', ...(cursor && { cursor }) });
    const pending = page.keys.filter((k) => typeof k.metadata?.address === 'string' && isAddressEqual(k.metadata.address as Address, address));
    await Promise.all(pending.map((k) => kv.delete(k.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return subs.length;
}

/**
 * Sets `address`'s level in every chat that watches it, re-arming each market. How many chats it changed; one its
 * list() missed is changed by applyChanges. Each chat is read back first and changed only while it still watches
 * `address`, so a /stop or a link to another wallet that list() doesn't show yet stands (2026-10-29 audit lead). Not
 * stillStored: the cron rewriting a chat's alert state meanwhile mustn't cost it the new level.
 */
export async function setThresholdOf(kv: AlertsKv, address: Address, threshold: AlertThreshold, nowMs = Date.now()): Promise<number> {
  await kv.put(levelKey(address), JSON.stringify({ threshold, at: nowMs }), { expirationTtl: CHANGE_TTL_S }).catch(() => undefined);
  const listed = (await listSubscriptions(kv)).filter((s) => isAddressEqual(s.address, address));
  const changed = await Promise.all(
    listed.map(async (s) => {
      const sub = await getSubscription(kv, s.chatId);
      if (!sub || !isAddressEqual(sub.address, address)) return false;
      await putSubscription(kv, { ...sub, threshold, below: {} }, nowMs);
      return true;
    }),
  );
  return changed.filter(Boolean).length;
}

/**
 * `sub` after the signed changes its wallet made since asking for its link, within CHANGE_TTL_S: null when the wallet
 * turned its alerts off since, otherwise with any level it set since (every market re-armed). The same object when
 * nothing changed. Two KV reads.
 */
export async function applyChanges<S extends Subscription>(kv: AlertsKv, sub: S): Promise<S | null> {
  const linkedAt = sub.linkedAt ?? 0;
  const [unlinked, level] = await Promise.all([kv.get(unlinkedKey(sub.address)), kv.get(levelKey(sub.address))]);
  if (unlinked !== null && Number(unlinked) >= linkedAt) return null;
  const l = parse(level ?? 'null') as { threshold?: unknown; at?: unknown } | null;
  if (l && isThreshold(l.threshold) && typeof l.at === 'number' && l.at >= linkedAt && l.threshold !== sub.threshold) {
    return { ...sub, threshold: l.threshold, below: {} };
  }
  return sub;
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
  const moved = timestamps(o.moved);
  const failing = typeof o.fails === 'number' && o.fails > 0 && typeof o.retryAt === 'number';
  return {
    ...link,
    chatId: o.chatId,
    below,
    ...(moved && { moved }),
    ...(failing && { fails: o.fails, retryAt: o.retryAt }),
    ...(typeof o.touchedAt === 'number' && { touchedAt: o.touchedAt }),
    ...(typeof o.linkedAt === 'number' && { linkedAt: o.linkedAt }),
  };
}

/** A stored `moved` map: its numeric entries, or undefined when it has none. */
function timestamps(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const entries = Object.entries(v).filter(([, t]) => typeof t === 'number' && Number.isFinite(t));
  return entries.length ? (Object.fromEntries(entries) as Record<string, number>) : undefined;
}

/** The cron's own state between runs. */
export interface RunState {
  /** Where the next run starts among private chats and among groups (index into each, sorted by chat id). */
  privateStart: number;
  groupStart: number;
  /**
   * Per chain id, the first wallet the last run's reads there left unread: the next run starts at it, or at the next
   * one after it in sorted order once it has gone. A chain whose last run read them all has none.
   */
  walletStarts: Record<string, Address>;
  /** Telegram asked to wait (429 retry_after) until then (unix ms). */
  pauseUntil?: number;
}

const RUN_KEY = 'run:v1';

export async function getRunState(kv: AlertsKv): Promise<RunState> {
  const o = parse((await kv.get(RUN_KEY)) ?? 'null') as Partial<RunState> | null;
  const int = (x: unknown) => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : 0);
  return {
    privateStart: int(o?.privateStart),
    groupStart: int(o?.groupStart),
    // An index (stored before 2026-10-29) is dropped: that chain's reads start from the first wallet once.
    walletStarts: Object.fromEntries(
      Object.entries(o?.walletStarts && typeof o.walletStarts === 'object' ? o.walletStarts : {}).flatMap(([k, v]) =>
        typeof v === 'string' && isAddress(v) ? [[k, getAddress(v)]] : [],
      ),
    ),
    ...(typeof o?.pauseUntil === 'number' && { pauseUntil: o.pauseUntil }),
  };
}

export async function putRunState(kv: AlertsKv, state: RunState): Promise<void> {
  await kv.put(RUN_KEY, JSON.stringify(state));
}
