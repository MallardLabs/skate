// The message a wallet signs (EIP-191 personal_sign) to link its alerts to a Telegram chat. The web builds the same
// text (apps/web/src/lib/alerts.ts, or import it from @skate/worker/client); keep the two byte for byte equal.

/** A signature may expire at most this far ahead (seconds). */
export const LINK_SIGNATURE_MAX_S = 10 * 60;

/** `address` checksummed (viem getAddress), `threshold` as the number posted, `expires` in unix seconds. */
export function alertsLinkMessage(address: string, threshold: number, expires: number): string {
  return `skate9 alerts\naddress: ${address}\nthreshold: ${threshold}\nexpires: ${expires}`;
}
