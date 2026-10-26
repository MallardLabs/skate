// The messages a wallet signs (EIP-191 personal_sign) to manage its Telegram alerts. The web builds the same text with
// alertsMessage (import it from @skate/worker/client); any copy must stay byte for byte equal.

/** A signature may expire at most this far ahead (seconds): the life of a nonce from GET /v1/alerts/telegram/nonce. */
export const LINK_SIGNATURE_MAX_S = 10 * 60;

/** link: ask for a t.me link that subscribes a chat. unlink: stop every chat's alerts. threshold: change the level. */
export type AlertsAction = 'link' | 'unlink' | 'threshold';

export interface AlertsMessageFields {
  action: AlertsAction;
  /** The app's host the wallet signs on, e.g. skate.mallard.workers.dev (one of ALERTS_DOMAINS). */
  domain: string;
  /** The chain the app was on (one of the worker's ALERTS_CHAIN_IDS): 46630, Robinhood Chain testnet, or 84532, Base Sepolia. */
  chainId: number;
  /** Checksummed (viem getAddress). */
  address: string;
  /** link and threshold only: the level, as the number posted. */
  threshold?: number;
  /** From GET /v1/alerts/telegram/nonce, good for one request. */
  nonce: string;
  /** Unix seconds, the nonce's own expiry. */
  expires: number;
}

export function alertsMessage(f: AlertsMessageFields): string {
  return [
    'skate9 alerts',
    `action: ${f.action}`,
    `domain: ${f.domain}`,
    `chain: ${f.chainId}`,
    `address: ${f.address}`,
    ...(f.threshold !== undefined ? [`threshold: ${f.threshold}`] : []),
    `nonce: ${f.nonce}`,
    `expires: ${f.expires}`,
  ].join('\n');
}

/** GET /v1/alerts/telegram/nonce. */
export interface AlertsNonceResponse {
  nonce: string;
  /** Unix seconds; sign it as `expires`. */
  expires: number;
  /** The chain to sign for when the body names none (an older app). */
  chainId: number;
  /** Every chain a body may name as its `chainId`. */
  chainIds?: number[];
}

/** POST body of /v1/alerts/telegram/link, /unlink and /threshold: the message's fields and the wallet's signature. */
export interface AlertsSignedBody {
  address: string;
  /** link and threshold only. */
  threshold?: number;
  domain: string;
  /** The chain signed for; absent: the nonce response's `chainId`. */
  chainId?: number;
  nonce: string;
  expires: number;
  signature: string;
}
