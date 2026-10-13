// Telegram Bot API: sending alerts, and answering the webhook's commands.
import type { Address } from 'viem';
import { errorMessage, UPSTREAM_TIMEOUT_MS } from '../http';
import { MESSAGES, parseCommand, startedMessage, statusMessage, type PositionHealth } from './rules';
import { consumeLink, deleteSubscription, getSubscription, putSubscription, type AlertsKv } from './store';

const API = 'https://api.telegram.org';

/** The parts of a Telegram Update the bot uses. */
export interface TelegramUpdate {
  update_id: number;
  message?: { chat?: { id?: number }; text?: string };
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
  /** Open positions of `address`, for /status. Throws when the chain can't be read. */
  readPositions(address: Address): Promise<PositionHealth[]>;
}

/** Handles /start <token>, /stop and /status. Returns the reply, or null for updates that need none. */
export async function handleUpdate(update: TelegramUpdate, deps: UpdateDeps): Promise<WebhookReply | null> {
  const chatId = update.message?.chat?.id;
  if (typeof chatId !== 'number') return null;
  const cmd = parseCommand(update.message?.text);

  switch (cmd?.command) {
    case 'start': {
      if (!cmd.arg) return reply(chatId, MESSAGES.noToken);
      const link = await consumeLink(deps.kv, cmd.arg);
      if (!link) return reply(chatId, MESSAGES.expired);
      await putSubscription(deps.kv, { ...link, chatId, below: {} });
      return reply(chatId, startedMessage(link.address, link.threshold));
    }
    case 'stop':
      await deleteSubscription(deps.kv, chatId);
      return reply(chatId, MESSAGES.stopped);
    case 'status': {
      const sub = await getSubscription(deps.kv, chatId);
      if (!sub) return reply(chatId, MESSAGES.notLinked);
      try {
        return reply(chatId, statusMessage(sub.address, sub.threshold, await deps.readPositions(sub.address)));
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
  /** `gone`: the chat no longer exists or blocked the bot, so the subscription should be dropped. */
  | { ok: false; error: string; gone: boolean };

/** Sends an alert. Never throws, and never reports the request URL (it contains the bot token). */
export async function sendMessage(botToken: string, chatId: number, text: string): Promise<SendResult> {
  try {
    const res = await fetch(`${API}/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const body = (await res.json().catch(() => null)) as { description?: string } | null;
    const error = body?.description ?? `HTTP ${res.status}`;
    return { ok: false, error, gone: res.status === 403 || (res.status === 400 && /chat not found/i.test(error)) };
  } catch (err) {
    return { ok: false, error: (err as Error)?.name === 'TimeoutError' ? 'timed out' : errorMessage(err), gone: false };
  }
}
