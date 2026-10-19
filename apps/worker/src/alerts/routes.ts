// HTTP side of the alerts: /v1/alerts/config, /v1/alerts/telegram/link and /v1/alerts/telegram/webhook.
import { getAddress, isAddress, isHex, verifyMessage, type Hex } from 'viem';
import type { Env } from '../env';
import { json } from '../http';
import type { AlertsConfigResponse, AlertsLinkResponse } from '../types';
import { readOpenPositions } from './chain';
import { alertsConfig, isThreshold, THRESHOLDS } from './config';
import { alertsLinkMessage, LINK_SIGNATURE_MAX_S } from './message';
import { MESSAGES } from './rules';
import { createLink, overRateLimit } from './store';
import { handleUpdate, reply, verifyWebhookSecret, type TelegramUpdate } from './telegram';

export function alertsConfigResponse(env: Env): AlertsConfigResponse {
  const cfg = alertsConfig(env);
  return cfg ? { telegram: true, botUsername: cfg.botUsername } : { telegram: false };
}

/** Slack for the browser's clock running ahead of the worker's. */
const CLOCK_SKEW_S = 60;

/**
 * POST { address, threshold, expires, signature } → a one-time t.me link that subscribes whichever chat presses Start.
 * `signature` is the wallet's EIP-191 signature over alertsLinkMessage(address, threshold, expires), with `expires`
 * (unix seconds) at most ten minutes ahead, so only the wallet's owner can link it.
 */
export async function linkTelegram(request: Request, env: Env, nowMs = Date.now()): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return json({ error: 'Telegram alerts are not configured' }, { status: 503 });

  const body = (await readJson(request, 1024)) as { address?: unknown; threshold?: unknown; expires?: unknown; signature?: unknown } | null;
  const address = body?.address;
  if (typeof address !== 'string' || !isAddress(address)) {
    return json({ error: 'address must be a valid 0x address' }, { status: 400 });
  }
  if (!isThreshold(body?.threshold)) {
    return json({ error: `threshold must be one of ${THRESHOLDS.join(', ')}` }, { status: 400 });
  }
  const expires = body.expires;
  const nowS = Math.floor(nowMs / 1000);
  if (typeof expires !== 'number' || !Number.isSafeInteger(expires)) {
    return json({ error: 'expires must be a unix time in seconds' }, { status: 400 });
  }
  if (expires <= nowS) return json({ error: 'Signature expired. Try again.' }, { status: 401 });
  if (expires > nowS + LINK_SIGNATURE_MAX_S + CLOCK_SKEW_S) {
    return json({ error: 'expires must be at most 10 minutes ahead' }, { status: 400 });
  }
  const signature = body.signature;
  if (typeof signature !== 'string' || !isHex(signature) || signature.length > 2 + 2 * 256) {
    return json({ error: 'signature must be a 0x hex string' }, { status: 400 });
  }
  const signer = getAddress(address);
  const message = alertsLinkMessage(signer, body.threshold, expires);
  const valid = await verifyMessage({ address: signer, message, signature: signature as Hex }).catch(() => false);
  if (!valid) return json({ error: 'Signature does not match the address' }, { status: 401 });

  if (await overRateLimit(cfg.kv, request.headers.get('cf-connecting-ip') ?? 'unknown', nowMs)) {
    return json({ error: 'Too many requests. Try again in a few minutes.' }, { status: 429 });
  }

  const { token, expiresAt } = await createLink(cfg.kv, { address: signer, threshold: body.threshold }, nowMs);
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
