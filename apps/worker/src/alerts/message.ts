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
  /** Where the positions are watched: Robinhood Chain testnet, 46630. */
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
  chainId: number;
}

/** POST body of /v1/alerts/telegram/link, /unlink and /threshold: the message's fields and the wallet's signature. */
export interface AlertsSignedBody {
  address: string;
  /** link and threshold only. */
  threshold?: number;
  domain: string;
  nonce: string;
  expires: number;
  signature: string;
}
