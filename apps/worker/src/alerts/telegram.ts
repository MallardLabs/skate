// Telegram Bot API: sending alerts, and answering the webhook's commands.
import type { Address } from 'viem';
import { errorMessage, UPSTREAM_TIMEOUT_MS } from '../http';
import { STATUS_RENEW_AFTER_S } from './config';
import { MESSAGES, parseCommand, startedMessage, statusMessage, type PositionHealth } from './rules';
import { applyChanges, consumeLink, deleteSubscription, getSubscription, moveSubscription, putSubscription, type AlertsKv } from './store';

const API = 'https://api.telegram.org';

/**
 * The parts of a Telegram Update the bot uses. my_chat_member arrives only when setWebhook's allowed_updates lists it
 * (with "message").
 */
export interface TelegramUpdate {
  update_id: number;
  /** `migrate_to_chat_id`: sent in a group that just became a supergroup, which has this new id. */
  message?: { chat?: { id?: number }; text?: string; migrate_to_chat_id?: number };
  /** The bot's own membership changed: "kicked" (blocked, or removed from a group) and "left" end the alerts. */
  my_chat_member?: { chat?: { id?: number }; new_chat_member?: { status?: string } };
}

/**
 * A Bot API call sent back as the webhook's response body: Telegram performs it for us, saving a request. Its result
 * isn't reported, which is fine for command replies.
 */
export interface WebhookReply {
  method: 'sendMessage';
  chat_id: number;
  text: string;
  link_preview_options: { is_disabled: true };
}

export function reply(chatId: number, text: string): WebhookReply {
  return { method: 'sendMessage', chat_id: chatId, text, link_preview_options: { is_disabled: true } };
}

/** Constant-time check of the X-Telegram-Bot-Api-Secret-Token header against the secret given to setWebhook. */
export function verifyWebhookSecret(header: string | null, secret: string): boolean {
  if (header === null || !secret) return false;
  const a = new TextEncoder().encode(header);
  const b = new TextEncoder().encode(secret);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i]!;
  return diff === 0;
}

export interface UpdateDeps {
  kv: AlertsKv;
  /** Open positions of `address`, for /status, and whether some market couldn't be read. Throws when none could. */
  readPositions(address: Address): Promise<{ positions: PositionHealth[]; incomplete: boolean }>;
}

/**
 * Handles /start <token>, /stop and /status, the bot being removed from a chat, and a group's upgrade to a supergroup.
 * Returns the reply, or null for updates that need none.
 */
export async function handleUpdate(update: TelegramUpdate, deps: UpdateDeps, nowMs = Date.now()): Promise<WebhookReply | null> {
  const member = update.my_chat_member;
  if (member) {
    const id = member.chat?.id;
    const status = member.new_chat_member?.status;
    if (typeof id === 'number' && (status === 'kicked' || status === 'left')) await deleteSubscription(deps.kv, id);
    return null;
  }
  const chatId = update.message?.chat?.id;
  if (typeof chatId !== 'number') return null;
  const migrateTo = update.message?.migrate_to_chat_id;
  if (typeof migrateTo === 'number') {
    await moveSubscription(deps.kv, chatId, migrateTo);
    return null;
  }
  const cmd = parseCommand(update.message?.text);

  switch (cmd?.command) {
    case 'start': {
      if (!cmd.arg) return reply(chatId, MESSAGES.noToken);
      const link = await consumeLink(deps.kv, cmd.arg);
      if (!link) return reply(chatId, MESSAGES.expired);
      // The wallet may have turned its alerts off, or changed its level, since it asked for this link.
      const linked = { address: link.address, threshold: link.threshold, chatId, below: {}, linkedAt: link.createdAt ?? nowMs };
      const sub = await applyChanges(deps.kv, linked);
      if (!sub) return reply(chatId, MESSAGES.expired);
      const before = await getSubscription(deps.kv, chatId);
      await putSubscription(deps.kv, sub, nowMs);
      const replaced = before && before.address !== sub.address ? before.address : undefined;
      return reply(chatId, startedMessage(sub.address, sub.threshold, replaced));
    }
    case 'stop':
      await deleteSubscription(deps.kv, chatId);
      return reply(chatId, MESSAGES.stopped);
    case 'status': {
      const sub = await getSubscription(deps.kv, chatId);
      if (!sub) return reply(chatId, MESSAGES.notLinked);
      // Activity renews it, at most once a day so /status can't spend KV's writes, and a refused write never costs the reply.
      if (sub.touchedAt === undefined || nowMs - sub.touchedAt >= STATUS_RENEW_AFTER_S * 1000) {
        await putSubscription(deps.kv, sub, nowMs).catch(() => undefined);
      }
      try {
        const { positions, incomplete } = await deps.readPositions(sub.address);
        return reply(chatId, statusMessage(sub.address, sub.threshold, positions, incomplete));
      } catch {
        return reply(chatId, MESSAGES.readFailed);
      }
    }
    default:
      return update.message?.text ? reply(chatId, MESSAGES.help) : null;
  }
}

export type SendResult =
  | { ok: true }
  /**
   * `gone`: the chat no longer exists or blocked the bot, so the subscription should be dropped. `retryAfter`
   * (seconds): Telegram's 429 asks the bot to send nothing more until then. `migrateTo`: the group became a
   * supergroup with this id.
   */
  | { ok: false; error: string; gone: boolean; retryAfter?: number; migrateTo?: number };

/**
 * Sends an alert. Never throws, and never reports the bot token: redirects aren't followed (the request's path holds
 * it), and any error text has the token, and any "bot<token>" path, replaced.
 */
export async function sendMessage(botToken: string, chatId: number, text: string): Promise<SendResult> {
  const redact = (msg: string) => msg.split(botToken).join('<token>').replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>');
  try {
    const res = await fetch(`${API}/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const body = (await res.json().catch(() => null)) as {
      description?: string;
      parameters?: { retry_after?: unknown; migrate_to_chat_id?: unknown };
    } | null;
    const error = redact(body?.description ?? `HTTP ${res.status}`);
    const retryAfter = body?.parameters?.retry_after;
    const migrateTo = body?.parameters?.migrate_to_chat_id;
    return {
      ok: false,
      error,
      gone: res.status === 403 || (res.status === 400 && /chat not found/i.test(error)),
      ...(res.status === 429 && { retryAfter: typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : 60 }),
      ...(typeof migrateTo === 'number' && { migrateTo }),
    };
  } catch (err) {
    return { ok: false, error: (err as Error)?.name === 'TimeoutError' ? 'timed out' : redact(errorMessage(err)), gone: false };
  }
}
