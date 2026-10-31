// Pure decision logic for the price keeper (unit-tested).

export interface RoundData {
  answer: bigint;
  /** Unix seconds. */
  updatedAt: bigint;
  decimals: number;
}

export type Decision =
  | { update: true; answer: bigint; publishedAt: bigint; clamped: boolean; reason: 'answer changed' | 'new round' }
  /** `moveBps`: refused as too big a move (a real one needs a manual setAnswer). */
  | { update: false; reason: string; moveBps?: bigint };

export interface DecideInput {
  mainnet: RoundData;
  testnet: RoundData;
  /** Latest testnet block timestamp (seconds). */
  testnetBlockTimestamp: bigint;
  /** The testnet answer when this ANCHOR_WINDOW_S window began (the keeper keeps it in KV); absent = no window bound. */
  anchor?: bigint;
  /** The newest mainnet round's updatedAt the testnet feed took (the keeper keeps it in KV): an older one is not copied. */
  lastMainnetAt?: bigint;
}

/**
 * An answer this far (bps) from the testnet round is not copied in one step. This bounds one bad read, not a source
 * that keeps lying: that would walk the feed this far every run, which MAX_WINDOW_MOVE_BPS bounds.
 */
export const MAX_JUMP_BPS = 2_000n;
/** The feed may move at most this far (bps) from where it stood when the window began... */
export const MAX_WINDOW_MOVE_BPS = 2_000n;
/** ...within each window this long. */
export const ANCHOR_WINDOW_S = 6 * 3_600;
/** Robinhood Chain's mainnet Chainlink feeds publish at least this often (a 0.5% move or this heartbeat). */
export const MAINNET_HEARTBEAT_S = 24n * 3_600n;
/**
 * A mainnet round may be this far ahead of the latest testnet block (the two sequencers' clocks, a signing RPC a little
 * behind). One further ahead is no round mainnet has published, and as the round the feed took it would refuse every
 * later one.
 */
export const MAX_AHEAD_S = 5n * 60n;

/** How far `next` is from `prev`, in bps of `prev` (rounded down). */
export function jumpBps(prev: bigint, next: bigint): bigint {
  const diff = next > prev ? next - prev : prev - next;
  return (diff * 10_000n) / prev;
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
 * Copy each mainnet round as mainnet published it: its answer, stamped with its own publish time (clamped to the
 * testnet block), once it is newer than the testnet round. The account factory's price guard reads that updatedAt as
 * the source's publish time (SESSION_PRICE_AGE in session, fresh at the close out of it), so the testnet guard passes
 * and refuses what mainnet's would, a mainnet feed that stops publishing included. Market hours don't come into it: a
 * stock feed stops when mainnet's does. (The keeper used to stamp open markets with the block time so a 30-minute
 * "market open" check stayed fresh, which kept a dead mainnet round passing the testnet guard up to a day longer:
 * audit 2026-10-24, lead 13. The app now takes market hours from the session calendar.)
 *
 * Skip a mainnet round more than MAX_AHEAD_S ahead of the testnet block, an answer more than MAX_JUMP_BPS from the
 * testnet round or more than MAX_WINDOW_MOVE_BPS from the window's anchor, a mainnet round older than one the feed
 * already took (providers that lag can agree on a round behind it), and one older than the testnet round (the feed
 * never goes back in time). A real move that big needs a manual setAnswer.
 */
export function decideUpdate({ mainnet, testnet, testnetBlockTimestamp, anchor, lastMainnetAt }: DecideInput): Decision {
  if (mainnet.decimals !== testnet.decimals) {
    return { update: false, reason: `decimals mismatch (mainnet ${mainnet.decimals}, testnet ${testnet.decimals})` };
  }
  if (mainnet.updatedAt === 0n) return { update: false, reason: 'mainnet feed has no round' };
  if (mainnet.answer <= 0n) return { update: false, reason: 'mainnet answer is not positive' };
  if (mainnet.updatedAt - testnetBlockTimestamp > MAX_AHEAD_S) return { update: false, reason: 'mainnet round is ahead of the testnet clock' };
  if (lastMainnetAt !== undefined && mainnet.updatedAt < lastMainnetAt) return { update: false, reason: 'older than the mainnet round copied' };
  // A testnet feed with no round yet takes any answer.
  if (testnet.answer > 0n && testnet.updatedAt > 0n) {
    const diff = mainnet.answer > testnet.answer ? mainnet.answer - testnet.answer : testnet.answer - mainnet.answer;
    if (diff * 10_000n > testnet.answer * MAX_JUMP_BPS) {
      const jump = jumpBps(testnet.answer, mainnet.answer);
      return { update: false, reason: `answer jumps ${Number(jump) / 100}% from the testnet round (max ${Number(MAX_JUMP_BPS) / 100}%)`, moveBps: jump };
    }
  }
  if (anchor !== undefined && anchor > 0n) {
    const move = jumpBps(anchor, mainnet.answer);
    // Exact, as the jump bound above: the floored `move` let a move up to a bp past the bound through (2026-10-29 D-16).
    const off = mainnet.answer > anchor ? mainnet.answer - anchor : anchor - mainnet.answer;
    if (off * 10_000n > anchor * MAX_WINDOW_MOVE_BPS) {
      return { update: false, reason: `answer moves ${Number(move) / 100}% in this window (max ${Number(MAX_WINDOW_MOVE_BPS) / 100}% per ${ANCHOR_WINDOW_S / 3_600} h)`, moveBps: move };
    }
  }

  const answerChanged = mainnet.answer !== testnet.answer;
  const { publishedAt, clamped } = clampPublishedAt(mainnet.updatedAt, testnetBlockTimestamp);
  // SkateMockFeed takes any past publish time: an older one would turn the feed back.
  if (publishedAt < testnet.updatedAt) return { update: false, reason: 'older than the testnet round' };
  if (!answerChanged && publishedAt === testnet.updatedAt) return { update: false, reason: 'no newer mainnet round' };
  return { update: true, answer: mainnet.answer, publishedAt, clamped, reason: answerChanged ? 'answer changed' : 'new round' };
}

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

/** `answer` grown at `apy` (compounded) over `seconds`, rounded down. */
export function accrueAnswer(answer: bigint, apy: number, seconds: bigint): bigint {
  if (seconds <= 0n || apy <= 0) return answer;
  const growthWad = BigInt(Math.round(Math.exp((Math.log1p(apy) * Number(seconds)) / SECONDS_PER_YEAR) * 1e18));
  return (answer * growthWad) / 10n ** 18n;
}

/**
 * Stand-in source for a yield-bearing feed whose mainnet rate can't be read: the testnet round grown at `apy` since it
 * was published. Only once it is `everySeconds` old (the keeper passes mainnet's heartbeat, as often as mainnet's own
 * rate publishes), so an outage costs one transaction a heartbeat, not one a run; before that the testnet round itself
 * comes back and decideUpdate finds nothing newer.
 */
export function accruedRound(testnet: RoundData, apy: number, nowSeconds: bigint, everySeconds: bigint): RoundData {
  const elapsed = nowSeconds - testnet.updatedAt;
  if (elapsed < everySeconds) return testnet;
  return { answer: accrueAnswer(testnet.answer, apy, elapsed), updatedAt: nowSeconds, decimals: testnet.decimals };
}

/** Feed older than `maxAgeSeconds`. */
export function isStale(updatedAt: bigint | number, nowSeconds: number, maxAgeSeconds: number): boolean {
  return nowSeconds - Number(updatedAt) > maxAgeSeconds;
}

const ET_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  hour: 'numeric',
  hourCycle: 'h23',
});
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HOUR_MS = 3_600_000;
/** The 24/5 session opens and closes at 20:00 New York time. */
const SESSION_HOUR = 20;

interface EtTime {
  year: number;
  month: number;
  day: number;
  /** 0 = Sunday. */
  weekday: number;
  hour: number;
}

function etTime(ms: number): EtTime {
  const parts = ET_PARTS.formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    weekday: WEEKDAYS.indexOf(get('weekday')),
    hour: Number(get('hour')),
  };
}

/**
 * Robinhood's 24/5 stock session: Sunday 20:00 ET → Friday 20:00 ET (exchange holidays not modelled).
 * Staleness alone can't tell this: the Chainlink stock feeds are deviation-triggered (0.5%) with a 24h heartbeat,
 * so multi-hour gaps between rounds are normal while the market is open.
 */
export function isUsEquity24x5Open(nowMs: number): boolean {
  const { weekday: day, hour } = etTime(nowMs);
  if (day === 6) return false; // Saturday
  if (day === 0) return hour >= SESSION_HOUR; // Sunday evening open
  if (day === 5) return hour < SESSION_HOUR; // Friday close
  return day >= 1 && day <= 4;
}

/**
 * When the next 24/5 session opens (Sunday 20:00 ET, as unix ms), or null while a session is open. The offset is
 * taken at the open itself, so a session that opens on a DST-change Sunday is still placed correctly.
 */
export function nextUsEquityOpen(nowMs: number): number | null {
  if (isUsEquity24x5Open(nowMs)) return null;
  // Closed only from Friday 20:00 to Sunday 20:00, so the next open is this coming Sunday (or today).
  const now = etTime(nowMs);
  const daysAhead = (7 - now.weekday) % 7;
  const sunday = new Date(Date.UTC(now.year, now.month - 1, now.day + daysAhead));
  const wallClock = Date.UTC(sunday.getUTCFullYear(), sunday.getUTCMonth(), sunday.getUTCDate(), SESSION_HOUR);
  // New York is UTC−4 (EDT) or UTC−5 (EST): keep whichever reads back as 20:00 on that Sunday.
  for (const offsetHours of [4, 5]) {
    const t = wallClock + offsetHours * HOUR_MS;
    const et = etTime(t);
    if (et.weekday === 0 && et.hour === SESSION_HOUR) return t;
  }
  return wallClock + 5 * HOUR_MS;
}
