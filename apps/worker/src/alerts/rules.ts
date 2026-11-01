// Pure alert logic and message text (unit-tested).
import { keccak256, toBytes } from 'viem';
import { isYieldMarket, PORTFOLIO_URL, RECOVERY_MARGIN, REMIND_AFTER_MS, thresholdFor, yieldThreshold } from './config';
import type { Subscription } from './store';

/** A subscriber's position in one market, as read this run. */
export interface PositionHealth {
  symbol: string;
  /** Has collateral or debt. Markets without a position are still reported, so their alert state can reset. */
  open: boolean;
  /** Collateral value × LLTV / debt; liquidatable below 1, Infinity without debt. */
  healthFactor: number;
  /** Exposure / equity; Infinity when equity <= 0. */
  leverage: number;
  /** Fractional price drop to the liquidation price; null without debt. */
  distanceToLiquidation: number | null;
  /** Health where trims start (lltv / preLltv), when the position's account lets the market's trim contract act. */
  trimsAt?: number;
  /** The market's trims couldn't be read: `trimsAt` is the earliest line the factory allows, where they may start. */
  trimsUnknown?: boolean;
  /** Its alert state's key in `below`: the symbol on Robinhood Chain testnet, `<chainId>:<symbol>` elsewhere. */
  key?: string;
}

/**
 * One position against its threshold. `lastAlertAt` is when it was last alerted while below (undefined = armed).
 * - Below the threshold: alert if armed, or again once REMIND_AFTER_MS has passed since the last alert.
 * - Back above threshold + RECOVERY_MARGIN, or closed: re-arm, so the next drop alerts at once.
 * - In between: stay quiet and keep the state.
 */
export function evaluateHealth(
  healthFactor: number,
  threshold: number,
  lastAlertAt: number | undefined,
  nowMs: number,
): { alert: boolean; lastAlertAt: number | undefined } {
  if (healthFactor < threshold) {
    const due = lastAlertAt === undefined || nowMs - lastAlertAt >= REMIND_AFTER_MS;
    return due ? { alert: true, lastAlertAt: nowMs } : { alert: false, lastAlertAt };
  }
  if (healthFactor >= threshold + RECOVERY_MARGIN) return { alert: false, lastAlertAt: undefined };
  return { alert: false, lastAlertAt };
}

export interface SubscriptionCheck {
  /** Positions to alert about now. */
  alerts: PositionHealth[];
  /** The subscription's next `below` state. */
  below: Record<string, number>;
  /** `below` differs from the stored one, so the subscription needs a write. */
  changed: boolean;
}

/**
 * Applies evaluateHealth to every market read this run, each against the subscriber's level for its kind (longs and
 * yield loops differ). Markets that failed to read keep their previous state.
 */
export function checkSubscription(
  sub: Pick<Subscription, 'threshold' | 'below'>,
  positions: readonly PositionHealth[],
  nowMs: number,
): SubscriptionCheck {
  const below = { ...sub.below };
  const alerts: PositionHealth[] = [];
  for (const p of positions) {
    const key = p.key ?? p.symbol;
    const r = evaluateHealth(p.healthFactor, thresholdFor(sub.threshold, p.symbol, p.trimsAt), sub.below[key], nowMs);
    if (r.alert) alerts.push(p);
    if (r.lastAlertAt === undefined) delete below[key];
    else below[key] = r.lastAlertAt;
  }
  const keys = new Set([...Object.keys(sub.below), ...Object.keys(below)]);
  const changed = [...keys].some((k) => sub.below[k] !== below[k]);
  return { alerts, below, changed };
}

/**
 * "MSTR 4.1× long: health 1.06. Trims start at 1.05. 6% from liquidation." A yield loop ("spUSDG 5.0× loop: health
 * 1.04. Trims start at 1.03.") leaves out the distance: its price is the issuer's exchange rate, so a "% from
 * liquidation" would read like a market dip. The trim line shows only when the position's account allows trims.
 */
export function describePosition(p: PositionHealth): string {
  const lev = Number.isFinite(p.leverage) ? `${p.leverage.toFixed(1)}× ` : '';
  const kind = isYieldMarket(p.symbol) ? 'loop' : 'long';
  if (!Number.isFinite(p.healthFactor)) return `${p.symbol} ${lev}${kind}: no debt.`;
  const trims = p.trimsAt !== undefined ? ` Trims ${p.trimsUnknown ? 'may start' : 'start'} at ${p.trimsAt.toFixed(2)}.` : '';
  const head = `${p.symbol} ${lev}${kind}: health ${p.healthFactor.toFixed(2)}.`;
  const d = p.distanceToLiquidation;
  if (p.healthFactor < 1 || d === null || d <= 0) return `${head} Liquidatable now.`;
  if (trims) return isYieldMarket(p.symbol) ? `${head}${trims}` : `${head}${trims} ${percent(d)} from liquidation.`;
  return isYieldMarket(p.symbol) ? head : `${head} ${percent(d)} from liquidation.`;
}

function percent(x: number): string {
  const pct = x * 100;
  return `${pct < 1 ? pct.toFixed(1) : Math.round(pct)}%`;
}

export function alertMessage(positions: readonly PositionHealth[]): string {
  return [...positions.map(describePosition), PORTFOLIO_URL].join('\n');
}

export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/**
 * Reply to /status: the watched wallet, its levels, and each open position, least healthy first. `incomplete`: some
 * market couldn't be read, so the list may be short (and "No open positions." would be a guess).
 */
export function statusMessage(address: string, threshold: number, positions: readonly PositionHealth[], incomplete = false): string {
  const loops = positions.some((p) => isYieldMarket(p.symbol)) ? `, loops below ${yieldThreshold(threshold).toFixed(2)}` : '';
  const trims = positions.some((p) => p.trimsAt !== undefined) ? ', and before trims start' : '';
  const head = `${shortAddress(address)}, alerts below ${threshold.toFixed(2)}${loops}${trims}.`;
  const tail = incomplete ? [MESSAGES.partlyRead] : positions.length ? [] : ['No open positions.'];
  const sorted = [...positions].sort((a, b) => a.healthFactor - b.healthFactor);
  return [head, ...sorted.map(describePosition), ...tail].join('\n');
}

/** `replaced`: the wallet this chat watched until now, when it was another one (a chat watches one wallet). */
export function startedMessage(address: string, threshold: number, replaced?: string): string {
  const loops = yieldThreshold(threshold);
  const tail = loops !== threshold ? `, Earn loops ${loops.toFixed(2)}` : '';
  const was = replaced ? ` No longer watching ${shortAddress(replaced)}.` : '';
  return `Alerts on for ${shortAddress(address)} below health ${threshold.toFixed(2)}${tail}.${was} /status to check, /stop to turn off.`;
}

/**
 * A chat as logs may name it: "#" and 8 hex characters of a keyed hash, so a log reader can follow one chat across runs
 * without learning its Telegram id (a bare hash of a 10-digit id would be easy to reverse).
 */
export function chatTag(secret: string, chatId: number): string {
  return `#${keccak256(toBytes(`skate9 alerts log\n${secret}\n${chatId}`)).slice(2, 10)}`;
}

export const MESSAGES = {
  noToken: 'Open Skate and turn on Telegram alerts to link a wallet.',
  expired: 'That link has expired. Open Skate and turn on alerts again.',
  stopped: 'Alerts off.',
  notLinked: 'No wallet linked. Open Skate and turn on Telegram alerts.',
  readFailed: "Couldn't read positions right now. Try again in a minute.",
  partlyRead: "Some markets couldn't be read. Try again in a minute.",
  failed: 'Something went wrong. Try again in a minute.',
  help: '/status shows your positions. /stop turns alerts off.',
} as const;

/** "/start@SkateBot abc" → { command: 'start', arg: 'abc' }. Null for plain text. */
export function parseCommand(text: string | undefined): { command: string; arg: string } | null {
  const m = text?.trim().match(/^\/([a-z]+)(?:@\w+)?(?:\s+(\S+))?/i);
  return m ? { command: m[1]!.toLowerCase(), arg: m[2] ?? '' } : null;
}
