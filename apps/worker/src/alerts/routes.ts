// HTTP side of the alerts, all under /v1/alerts/ (alertsFetch routes them): config, telegram/nonce, telegram/link (POST
// to ask for a link, GET for its state), telegram/unlink, telegram/threshold and telegram/webhook.
import { getAddress, isAddress, isAddressEqual, isErc6492Signature, isHex, recoverMessageAddress, type Address, type Hex, type PublicClient } from 'viem';
import type { Env } from '../env';
import { json, logError } from '../http';
import type { AlertsConfigResponse, AlertsLinkResponse, AlertThreshold } from '../types';
import { keeperChain } from '../keeper/chains';
import { alertsVerifier, readOpenPositions } from './chain';
import {
  ALERTS_CHAIN_ID,
  ALERTS_CHAIN_IDS,
  alertsConfig,
  isAlertsDomain,
  isThreshold,
  LINK_STATUS_RATE_LIMIT,
  SIGNED_BODY_MAX_BYTES,
  THRESHOLDS,
  type AlertsConfig,
} from './config';
import { clientKey, hasRateLimiter, readJsonBody, withinLimit } from './limits';
import { alertsMessage, LINK_SIGNATURE_MAX_S, type AlertsAction, type AlertsNonceResponse } from './message';
import { issueNonce, nonceId, nonceValid } from './nonce';
import { MESSAGES } from './rules';
import { createLink, linkState, overRateLimit, setThresholdOf, spendNonce, unlinkAddress } from './store';
import { handleUpdate, reply, verifyWebhookSecret, type TelegramUpdate } from './telegram';

type Handler = (request: Request, env: Env, nowMs: number) => Promise<Response>;

const ROUTES: Record<string, Partial<Record<'GET' | 'POST', Handler>>> = {
  '/v1/alerts/config': { GET: async (_r, env) => json(alertsConfigResponse(env), { maxAge: 60 }) },
  '/v1/alerts/telegram/nonce': { GET: (_r, env, nowMs) => alertsNonce(env, nowMs) },
  '/v1/alerts/telegram/link': { POST: (r, env, nowMs) => linkTelegram(r, env, nowMs), GET: linkStatus },
  '/v1/alerts/telegram/unlink': { POST: unlinkTelegram },
  '/v1/alerts/telegram/threshold': { POST: setThreshold },
  '/v1/alerts/telegram/webhook': { POST: (r, env) => telegramWebhook(r, env) },
};

/** Every /v1/alerts/ route, with its methods; null for any other path. */
export async function alertsFetch(request: Request, env: Env, nowMs = Date.now()): Promise<Response | null> {
  const route = ROUTES[new URL(request.url).pathname];
  if (!route) return null;
  const handler = route[request.method === 'HEAD' ? 'GET' : (request.method as 'GET' | 'POST')];
  if (!handler) return json({ error: 'Method not allowed' }, { status: 405 });
  return handler(request, env, nowMs);
}

export function alertsConfigResponse(env: Env): AlertsConfigResponse {
  const cfg = alertsConfig(env);
  return cfg ? { telegram: true, botUsername: cfg.botUsername } : { telegram: false };
}

const notConfigured = () => json({ error: 'Telegram alerts are not configured' }, { status: 503 });

/** GET: a server nonce for one signed request, good for LINK_SIGNATURE_MAX_S. Writes nothing. */
async function alertsNonce(env: Env, nowMs: number): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return notConfigured();
  const { nonce, expires } = await issueNonce(cfg.webhookSecret, Math.floor(nowMs / 1000));
  const res: AlertsNonceResponse = { nonce, expires, chainId: ALERTS_CHAIN_ID, chainIds: [...ALERTS_CHAIN_IDS] };
  return json(res);
}

/** Slack for the browser's clock running ahead of the worker's. */
const CLOCK_SKEW_S = 60;
/** A contract wallet's signature can be long (ERC-6492 wraps its deployment); an EOA's is 65 bytes. */
const MAX_SIGNATURE_BYTES = 3 * 1024;

/**
 * POST { address, threshold, domain, chainId?, nonce, expires, signature } → a one-time t.me link that subscribes
 * whichever chat presses Start. `signature` is the wallet's EIP-191 signature over alertsMessage with action "link",
 * the app's domain, the chain the app is on (one of ALERTS_CHAIN_IDS; 46630 when `chainId` is left out) and a nonce from
 * GET /v1/alerts/telegram/nonce, so only the wallet's owner can link it, once. The subscription watches the wallet on
 * every chain alerts cover.
 */
export async function linkTelegram(request: Request, env: Env, nowMs = Date.now()): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return notConfigured();
  const signed = await readSigned(request, env, cfg, 'link', nowMs);
  if (signed instanceof Response) return signed;
  const { token, expiresAt } = await createLink(cfg.kv, { address: signed.address, threshold: signed.threshold! }, nowMs);
  const res: AlertsLinkResponse = { url: `https://t.me/${cfg.botUsername}?start=${token}`, expiresAt };
  return json(res);
}

/** GET ?token=: whether that link is still waiting for Start ("pending"), was used ("linked"), or is gone ("expired"). */
async function linkStatus(request: Request, env: Env, nowMs: number): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return notConfigured();
  if (!(await withinLimit(env, `status:${clientKey(request)}`, nowMs, { limit: LINK_STATUS_RATE_LIMIT, isolateOnly: true }))) {
    return json({ error: 'Too many requests. Try again in a few minutes.' }, { status: 429 });
  }
  const token = new URL(request.url).searchParams.get('token') ?? '';
  return json({ status: await linkState(cfg.kv, token) });
}

/** POST { address, domain, nonce, expires, signature } (action "unlink"): ends every chat's alerts for the wallet. */
async function unlinkTelegram(request: Request, env: Env, nowMs: number): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return notConfigured();
  const signed = await readSigned(request, env, cfg, 'unlink', nowMs);
  if (signed instanceof Response) return signed;
  return json({ unlinked: await unlinkAddress(cfg.kv, signed.address, nowMs) });
}

/** POST { address, threshold, domain, nonce, expires, signature } (action "threshold"): the wallet's new level. */
async function setThreshold(request: Request, env: Env, nowMs: number): Promise<Response> {
  const cfg = alertsConfig(env);
  if (!cfg) return notConfigured();
  const signed = await readSigned(request, env, cfg, 'threshold', nowMs);
  if (signed instanceof Response) return signed;
  return json({ updated: await setThresholdOf(cfg.kv, signed.address, signed.threshold!, nowMs) });
}

/**
 * Reads and checks a signed request, cheapest step first: a capped body, a per-IP limit that uses no KV, the fields,
 * the nonce's HMAC and expiry, the signature (an RPC call only for contract wallets), and last the nonce's single use
 * in KV. The signer and level, or the response that refuses it.
 */
async function readSigned(
  request: Request,
  env: Env,
  cfg: AlertsConfig,
  action: AlertsAction,
  nowMs: number,
): Promise<{ address: Address; threshold?: AlertThreshold } | Response> {
  const read = await readJsonBody(request, SIGNED_BODY_MAX_BYTES, { needLength: true });
  if (!read.ok) return json({ error: read.error }, { status: read.status });
  const ip = clientKey(request);
  if (!(await withinLimit(env, `${action}:${ip}`, nowMs))) {
    return json({ error: 'Too many requests. Try again in a few minutes.' }, { status: 429 });
  }

  const body = read.value as {
    address?: unknown;
    threshold?: unknown;
    domain?: unknown;
    chainId?: unknown;
    nonce?: unknown;
    expires?: unknown;
    signature?: unknown;
  } | null;
  const address = body?.address;
  if (typeof address !== 'string' || !isAddress(address)) {
    return json({ error: 'address must be a valid 0x address' }, { status: 400 });
  }
  // The chain the app signed on; an older app names none and signed for ALERTS_CHAIN_ID.
  const chainId = body?.chainId ?? ALERTS_CHAIN_ID;
  if (typeof chainId !== 'number' || !ALERTS_CHAIN_IDS.includes(chainId)) {
    return json({ error: `chainId must be one of ${ALERTS_CHAIN_IDS.join(', ')}` }, { status: 400 });
  }
  const withLevel = action !== 'unlink';
  if (withLevel && !isThreshold(body?.threshold)) {
    return json({ error: `threshold must be one of ${THRESHOLDS.join(', ')}` }, { status: 400 });
  }
  const domain = body?.domain;
  if (typeof domain !== 'string' || !isAlertsDomain(domain)) return json({ error: 'domain is not this app' }, { status: 400 });
  const { nonce, expires, signature } = body as { nonce?: unknown; expires?: unknown; signature?: unknown };
  if (typeof expires !== 'number' || !Number.isSafeInteger(expires)) {
    return json({ error: 'expires must be a unix time in seconds' }, { status: 400 });
  }
  if (typeof signature !== 'string' || !isHex(signature) || signature.length > 2 + 2 * MAX_SIGNATURE_BYTES) {
    return json({ error: 'signature must be a 0x hex string' }, { status: 400 });
  }
  const nowS = Math.floor(nowMs / 1000);
  if (expires <= nowS) return json({ error: 'Signature expired. Try again.' }, { status: 401 });
  if (expires > nowS + LINK_SIGNATURE_MAX_S + CLOCK_SKEW_S) {
    return json({ error: 'expires must be at most 10 minutes ahead' }, { status: 400 });
  }
  if (typeof nonce !== 'string' || !(await nonceValid(cfg.webhookSecret, nonce, expires))) {
    return json({ error: 'Request not recognized. Sign again.' }, { status: 401 });
  }

  const signer = getAddress(address);
  const threshold = withLevel ? (body!.threshold as AlertThreshold) : undefined;
  const message = alertsMessage({ action, domain, chainId, address: signer, threshold, nonce, expires });
  const valid = await signatureValid(env, signer, message, signature, chainId);
  if (valid === null) return json({ error: "Couldn't check the signature. Try again." }, { status: 503 });
  if (!valid) return json({ error: 'Signature not accepted. Sign with the connected wallet.' }, { status: 401 });

  // Without the rate-limit binding, also count accepted requests per IP across isolates (KV, approximate).
  if (!hasRateLimiter(env) && (await overRateLimit(cfg.kv, ip, nowMs))) {
    return json({ error: 'Too many requests. Try again in a few minutes.' }, { status: 429 });
  }
  if (!(await spendNonce(cfg.kv, nonceId(nonce), expires - nowS + CLOCK_SKEW_S))) {
    return json({ error: 'Signature already used. Sign again.' }, { status: 401 });
  }
  return { address: signer, ...(threshold !== undefined && { threshold }) };
}

/**
 * Whether `signature` is `address`'s over `message`: an EOA (or an EIP-7702 account) by ecrecover, without any RPC
 * call; a contract wallet by ERC-1271 on the chain it signed for (`chainId`), or ERC-6492 when it isn't deployed yet.
 * The chain's own RPC (its first read URL) decides; when it can't be asked, two of the other read RPCs must agree, so
 * no one third-party fallback can say yes. Null when that can't be had. An RPC can't be asked when any request of its
 * check failed short of a revert, its eth_call included: viem answers "not signed" then (2026-10-29 final F-16).
 */
async function signatureValid(env: Env, address: Address, message: string, signature: Hex, chainId = ALERTS_CHAIN_ID): Promise<boolean | null> {
  try {
    if (isAddressEqual(await recoverMessageAddress({ message, signature }), address)) return true;
  } catch {
    // Not a plain ECDSA signature: a contract wallet's, or junk.
  }
  const chain = keeperChain(chainId);
  if (!chain) return null;
  const [own, ...others] = chain.readUrls(env);
  const ask = async (url: string) => {
    let failed = false;
    const answer = await signedOn(alertsVerifier(url, chain, () => (failed = true)), address, message, signature);
    return answer === false && failed ? null : answer;
  };
  const first = own ? await ask(own) : null;
  if (first !== null) return first;
  const answers = await Promise.all(others.map(ask));
  const yes = answers.filter((a) => a === true).length;
  const no = answers.filter((a) => a === false).length;
  return yes >= 2 && no === 0 ? true : no >= 2 && yes === 0 ? false : null;
}

/** One RPC's answer to whether `address` signed `message` (see signatureValid); null when it couldn't be asked. */
async function signedOn(client: PublicClient, address: Address, message: string, signature: Hex): Promise<boolean | null> {
  let code: Hex | undefined;
  try {
    code = await client.getCode({ address });
  } catch {
    return null;
  }
  if ((!code || code === '0x') && !isErc6492Signature(signature)) return false;
  try {
    return await client.verifyMessage({ address, message, signature });
  } catch {
    return null;
  }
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
  const read = await readJsonBody(request, 64 * 1024);
  if (!read.ok) return json({ error: read.error }, { status: read.status });
  const update = read.value as TelegramUpdate | null;
  if (!update || typeof update !== 'object') return json({ error: 'Invalid update' }, { status: 400 });

  try {
    const out = await handleUpdate(update, { kv: cfg.kv, readPositions: (address) => readOpenPositions(env, address) });
    return json(out ?? {});
  } catch (err) {
    console.error('[alerts] webhook failed:', logError(err));
    const chatId = update.message?.chat?.id;
    return json(typeof chatId === 'number' ? reply(chatId, MESSAGES.failed) : {});
  }
}
