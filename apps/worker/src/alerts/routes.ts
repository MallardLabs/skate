// HTTP side of the alerts: /v1/alerts/config, /v1/alerts/telegram/link and /v1/alerts/telegram/webhook.
import { getAddress, isAddress } from 'viem';
import type { Env } from '../env';
import { json } from '../http';
import type { AlertsConfigResponse, AlertsLinkResponse } from '../types';
import { readOpenPositions } from './chain';
import { alertsConfig, isThreshold, THRESHOLDS } from './config';
import { MESSAGES } from './rules';
import { createLink, overRateLimit } from './store';
import { handleUpdate, reply, verifyWebhookSecret, type TelegramUpdate } from './telegram';

export function alertsConfigResponse(env: Env): AlertsConfigResponse {
  const cfg = alertsConfig(env);
  return cfg ? { telegram: true, botUsername: cfg.botUsername } : { telegram: false };
}

/** POST { address, threshold } → a one-time t.me link that subscribes whichever chat presses Start. */
export async function linkTelegram(request: Request, env: Env, nowMs = Date.now()): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return json({ error: 'Telegram alerts are not configured' }, { status: 503 });

  const body = (await readJson(request, 1024)) as { address?: unknown; threshold?: unknown } | null;
  const address = body?.address;
  if (typeof address !== 'string' || !isAddress(address)) {
    return json({ error: 'address must be a valid 0x address' }, { status: 400 });
  }
  if (!isThreshold(body?.threshold)) {
    return json({ error: `threshold must be one of ${THRESHOLDS.join(', ')}` }, { status: 400 });
  }
  if (await overRateLimit(cfg.kv, request.headers.get('cf-connecting-ip') ?? 'unknown', nowMs)) {
    return json({ error: 'Too many requests. Try again in a few minutes.' }, { status: 429 });
  }

  const { token, expiresAt } = await createLink(cfg.kv, { address: getAddress(address), threshold: body.threshold }, nowMs);
  const res: AlertsLinkResponse = { url: `https://t.me/${cfg.botUsername}?start=${token}`, expiresAt };
  return json(res);
}

/**
 * Telegram's webhook. Rejects calls without the secret token. Replies ride on the response body, and handled errors
 * still answer 200 so Telegram doesn't redeliver the update.
 */
export async function telegramWebhook(request: Request, env: Env): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return json({ error: 'Not found' }, { status: 404 });
  if (!verifyWebhookSecret(request.headers.get('x-telegram-bot-api-secret-token'), cfg.webhookSecret)) {
    return json({ error: 'Unauthorized' }, { status: 401 });
  }
  const update = (await readJson(request, 64 * 1024)) as TelegramUpdate | null;
  if (!update || typeof update !== 'object') return json({ error: 'Invalid update' }, { status: 400 });

  try {
    const out = await handleUpdate(update, { kv: cfg.kv, readPositions: (address) => readOpenPositions(env, address) });
    return json(out ?? {});
  } catch (err) {
    console.error('[alerts] webhook failed:', err);
    const chatId = update.message?.chat?.id;
    return json(typeof chatId === 'number' ? reply(chatId, MESSAGES.failed) : {});
  }
}

/** The body as JSON, or null when it is larger than `maxBytes` or not JSON. */
async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
