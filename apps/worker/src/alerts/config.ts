import type { Env } from '../env';
import type { AlertThreshold } from '../types';

/** The alerts run every this many minutes. */
export const ALERTS_EVERY_MIN = 5;

/**
 * Whether the minute cron at `scheduledTimeMs` should end with an alerts run: every ALERTS_EVERY_MIN minutes. Running
 * them as the keeper chain's last step, rather than on their own trigger, keeps the two off the testnet RPC at once.
 */
export const alertsDue = (scheduledTimeMs: number): boolean => new Date(scheduledTimeMs).getUTCMinutes() % ALERTS_EVERY_MIN === 0;

/** Telegram sends per run: each is a subrequest, and Workers Free allows 50 per invocation, reads included. */
export const ALERTS_MAX_SENDS = 25;
/** A run starts no send this long after its reads are done. */
export const ALERTS_RUN_BUDGET_MS = 20_000;
/**
 * A run reads its subscribers' wallets this many at a time, and starts no slice this long after the first: however
 * many subscribe, the reads end in a few seconds (the "few seconds for its reads" of keeper/schedule.ts's
 * ALERTS_RESERVE_MS), so the alerts can't hold the keeper's lease past the minute. Wallets left over are read first
 * next run.
 */
export const ALERTS_READ_SLICE = 50;
export const ALERTS_READ_BUDGET_MS = 5_000;
/** A chat whose sends fail (other than blocked or gone) waits this long, doubling each time up to the cap. */
export const SEND_BACKOFF_MS = 5 * 60 * 1000;
export const SEND_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
/** After this many failed sends in a row (about ten hours of backing off), the subscription is dropped. */
export const MAX_SEND_FAILURES = 8;

/** Health factors a subscriber can pick. They apply to longs; a yield loop uses the matching YIELD_THRESHOLDS level. */
export const THRESHOLDS: readonly AlertThreshold[] = [1.25, 1.15, 1.05];

/**
 * The same three levels for yield loops (Earn), matched by position. A loop's collateral is priced at its issuer's
 * exchange rate, so its health only drifts with interest or a write-down of that rate, never with a pool: it sits
 * close to 1.00 by design (1.14 at 5×), and longs' levels would alert from the moment it opens.
 */
export const YIELD_THRESHOLDS: readonly number[] = [1.04, 1.02, 1.01];

/** Earn's yield markets, by symbol (the web's MARKET_META kind "yield"). */
export const YIELD_MARKETS: ReadonlySet<string> = new Set(['spUSDG', 'syrupUSDG']);

export const isYieldMarket = (symbol: string) => YIELD_MARKETS.has(symbol);

/** The yield level matching a long's level (1.15 → 1.02); the level itself if it isn't one of THRESHOLDS. */
export function yieldThreshold(level: number): number {
  const i = (THRESHOLDS as readonly number[]).indexOf(level);
  return i >= 0 ? YIELD_THRESHOLDS[i]! : level;
}

/**
 * How far above the trim line (the health where trims start, lltv / preLltv) a position's alert level sits at least:
 * an alert should leave time to act before the first trim, and Earn's levels and MSTR's lowest sit inside the band.
 */
export const TRIM_ALERT_MARGIN = 0.02;

/**
 * A subscriber's level as it applies to one position: a yield loop gets the matching yield level, and a position its
 * account lets trim (`trimsAt`, the health where trims start) never less than TRIM_ALERT_MARGIN above that.
 */
export function thresholdFor(level: number, symbol: string, trimsAt?: number): number {
  const base = isYieldMarket(symbol) ? yieldThreshold(level) : level;
  return trimsAt === undefined ? base : Math.max(base, trimsAt + TRIM_ALERT_MARGIN);
}

/**
 * The chains alerts watch: a subscription follows its wallet on each (the same address everywhere), so one link
 * covers its positions on Robinhood Chain testnet and on the Base Sepolia mirror. A signed request names the chain the
 * app was on (ALERTS_CHAIN_ID when it names none, as older apps don't), which is where a contract wallet's signature
 * is checked.
 */
export const ALERTS_CHAIN_IDS: readonly number[] = [46630, 84532];
export const ALERTS_CHAIN_ID = 46630;

export const PORTFOLIO_URL = 'https://skate.mallard.workers.dev/portfolio';

/** The app's host, which signed alert requests name as their domain; a local dev server's host is accepted too. */
export const ALERTS_DOMAIN = new URL(PORTFOLIO_URL).host;
export const isAlertsDomain = (domain: string) => domain === ALERTS_DOMAIN || /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(domain);

/** Signed request bodies: room for a contract wallet's ERC-6492 signature, refused past this before they're read. */
export const SIGNED_BODY_MAX_BYTES = 8 * 1024;

/** One-time link tokens expire after 15 minutes. */
export const LINK_TTL_S = 15 * 60;

/**
 * A signed unlink or level change is kept this long, for /start and the cron to apply to a subscription KV's list()
 * didn't show yet (list() can lag a new key by a minute or so): a link's lifetime, the lag, and a cron cycle or two.
 */
export const CHANGE_TTL_S = 30 * 60;

/** Per IP and route, at most this many signed requests per window (before any signature check or KV use). */
export const LINK_RATE_LIMIT = 10;
export const LINK_RATE_WINDOW_S = 10 * 60;

/** Per IP, link status reads per window (counted in the isolate only; each costs one KV read). */
export const LINK_STATUS_RATE_LIMIT = 200;

/**
 * A subscription ends this long after its last activity: linking, /status, an alert, a level change, or the cron
 * finding the wallet holding a position. A placeholder until docs/legal/privacy.md sets [ALERT RETENTION PERIOD].
 */
export const SUB_TTL_S = 90 * 24 * 3600;
/** The cron renews a subscription whose wallet holds a position once it is this close to its end: one write a cycle. */
export const SUB_REFRESH_BEFORE_S = 7 * 24 * 3600;
/** /status renews a subscription only when it was last written this long ago: at most one KV write a day per chat. */
export const STATUS_RENEW_AFTER_S = 24 * 3600;

/** A cheaper-market hint (ALERTS_MOVE_HINTS) for one position goes out at most this often. */
export const CHEAPER_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether subscribers also hear of cheaper markets for their borrows (ALERTS_MOVE_HINTS "1"); closing markets always. */
export const moveHintsOn = (env: Pick<Env, 'ALERTS_MOVE_HINTS'>): boolean => env.ALERTS_MOVE_HINTS?.trim() === '1';

/** While a position stays below its threshold, remind the subscriber this often. */
export const REMIND_AFTER_MS = 4 * 60 * 60 * 1000;

/** A position re-arms once its health is this far back above the threshold, so jitter around it can't spam. */
export const RECOVERY_MARGIN = 0.02;

export interface AlertsConfig {
  kv: KVNamespace;
  botToken: string;
  botUsername: string;
  webhookSecret: string;
}

/** Alerts are on only with the ALERTS binding, both Telegram secrets and the bot's username; null otherwise. */
export function alertsConfig(env: Env): AlertsConfig | null {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
  const botUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '');
  if (!env.ALERTS || !botToken || !webhookSecret || !botUsername) return null;
  return { kv: env.ALERTS, botToken, botUsername, webhookSecret };
}

export function isThreshold(x: unknown): x is AlertThreshold {
  return typeof x === 'number' && (THRESHOLDS as readonly number[]).includes(x);
}
