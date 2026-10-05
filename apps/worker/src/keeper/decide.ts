// Pure decision logic for the price keeper (unit-tested).

export interface RoundData {
  answer: bigint;
  /** Unix seconds. */
  updatedAt: bigint;
  decimals: number;
}

export type Decision =
  | { update: true; answer: bigint; publishedAt: bigint; clamped: boolean; reason: 'answer changed' | 'refresh' }
  | { update: false; reason: string };

export interface DecideInput {
  mainnet: RoundData;
  testnet: RoundData;
  /** Latest testnet block timestamp (seconds). */
  testnetBlockTimestamp: bigint;
  /** Whether the underlying market is trading right now (24/5 for stocks, always for cbBTC/USDG). */
  marketOpen: boolean;
  /** While open, re-stamp an unchanged answer once the testnet round is at least this old. */
  refreshSeconds: bigint;
}

/**
 * SkateMockFeed.setAnswer reverts with FutureTimestamp if publishedAt > block.timestamp. The mainnet and testnet
 * sequencers' clocks can disagree by a few seconds, so never publish later than the latest testnet block. The tx
 * lands in a block at or after that one, so the clamped value always passes.
 */
export function clampPublishedAt(mainnetUpdatedAt: bigint, testnetBlockTimestamp: bigint): { publishedAt: bigint; clamped: boolean } {
  return mainnetUpdatedAt > testnetBlockTimestamp
    ? { publishedAt: testnetBlockTimestamp, clamped: true }
    : { publishedAt: mainnetUpdatedAt, clamped: false };
}

/**
 * Testnet feed freshness encodes "market open". SkateOracleSwapper treats a feed older than 30 min as stale
 * (stale-fee surcharge, "market closed" in the UI), but mainnet Chainlink rounds only land on a 0.5% move or the
 * 24h heartbeat, so copying mainnet's updatedAt would make USDG stale almost always and stocks look closed mid-session.
 *
 * - Open: publish the mainnet answer stamped with the testnet block time whenever the answer changed or the testnet
 *   round is older than `refreshSeconds`. The feed stays fresh all session.
 * - Closed: never refresh. Only push a changed answer, stamped with mainnet's own publish time (clamped), so the
 *   feed goes genuinely stale ~30 min after the close.
 */
export function decideUpdate({ mainnet, testnet, testnetBlockTimestamp, marketOpen, refreshSeconds }: DecideInput): Decision {
  if (mainnet.decimals !== testnet.decimals) {
    return { update: false, reason: `decimals mismatch (mainnet ${mainnet.decimals}, testnet ${testnet.decimals})` };
  }
  if (mainnet.updatedAt === 0n) return { update: false, reason: 'mainnet feed has no round' };
  if (mainnet.answer <= 0n) return { update: false, reason: 'mainnet answer is not positive' };

  const answerChanged = mainnet.answer !== testnet.answer;

  if (marketOpen) {
    const age = testnetBlockTimestamp - testnet.updatedAt;
    if (!answerChanged && age < refreshSeconds) return { update: false, reason: 'fresh' };
    return {
      update: true,
      answer: mainnet.answer,
      publishedAt: testnetBlockTimestamp,
      clamped: false,
      reason: answerChanged ? 'answer changed' : 'refresh',
    };
  }

  if (!answerChanged) return { update: false, reason: 'market closed, answer unchanged' };
  const { publishedAt, clamped } = clampPublishedAt(mainnet.updatedAt, testnetBlockTimestamp);
  return { update: true, answer: mainnet.answer, publishedAt, clamped, reason: 'answer changed' };
}

/** Feed older than `maxAgeSeconds`. */
export function isStale(updatedAt: bigint | number, nowSeconds: number, maxAgeSeconds: number): boolean {
  return nowSeconds - Number(updatedAt) > maxAgeSeconds;
}

const ET_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: 'numeric',
  hourCycle: 'h23',
});
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Robinhood's 24/5 stock session: Sunday 20:00 ET → Friday 20:00 ET (exchange holidays not modelled).
 * Staleness alone can't tell this: the Chainlink stock feeds are deviation-triggered (0.5%) with a 24h heartbeat,
 * so multi-hour gaps between rounds are normal while the market is open.
 */
export function isUsEquity24x5Open(nowMs: number): boolean {
  const parts = ET_PARTS.formatToParts(new Date(nowMs));
  const day = WEEKDAYS.indexOf(parts.find((p) => p.type === 'weekday')?.value ?? '');
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  if (day === 6) return false; // Saturday
  if (day === 0) return hour >= 20; // Sunday evening open
  if (day === 5) return hour < 20; // Friday close
  return day >= 1 && day <= 4;
}
