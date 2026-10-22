// Server nonces for signed alert requests. Stateless: a nonce is 16 random bytes plus an HMAC over them and its expiry,
// keyed by the webhook secret, so issuing one writes nothing and only this worker can mint one. A signed request spends
// its nonce once it is accepted (store.ts spendNonce).
import { LINK_SIGNATURE_MAX_S } from './message';

const LABEL = 'skate9 alerts nonce';
const NONCE_RE = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function mac(secret: string, id: string, expires: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${LABEL}\n${id}\n${expires}`)));
  return b64url(sig.slice(0, 16));
}

/** A fresh nonce, good until `expires` (unix seconds, LINK_SIGNATURE_MAX_S from now). */
export async function issueNonce(secret: string, nowS: number): Promise<{ nonce: string; expires: number }> {
  const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const expires = nowS + LINK_SIGNATURE_MAX_S;
  return { nonce: `${id}.${await mac(secret, id, expires)}`, expires };
}

/** Whether this worker issued `nonce` with this `expires` (expiry itself is checked by the caller). */
export async function nonceValid(secret: string, nonce: string, expires: number): Promise<boolean> {
  if (!NONCE_RE.test(nonce) || !Number.isSafeInteger(expires)) return false;
  const [id, tag] = nonce.split('.') as [string, string];
  const want = await mac(secret, id, expires);
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ tag.charCodeAt(i);
  return diff === 0;
}

/** The nonce's random part: its key once spent. */
export const nonceId = (nonce: string) => nonce.split('.')[0]!;
