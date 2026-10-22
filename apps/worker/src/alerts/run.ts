import type { Env } from '../env';
import { errorMessage } from '../http';
import { alertsClient, alertsDeployment, readHealth } from './chain';
import { ALERTS_CHAIN_ID, alertsConfig, SUB_REFRESH_BEFORE_S } from './config';
import { alertMessage, chatTag, checkSubscription } from './rules';
import { deleteSubscription, listSubscriptions, putSubscription } from './store';
import { sendMessage } from './telegram';

export interface AlertsRunSummary {
  /** Unix ms. */
  startedAt: number;
  durationMs: number;
  subscriptions: number;
  /** Chats messaged this run. */
  alerted: number;
  /** Subscriptions removed because the chat blocked the bot or no longer exists. */
  dropped: number;
  errors: string[];
  /** Set when the run did nothing (alerts not configured, no deployment). */
  skipped?: string;
}

/**
 * The alerts cron (ALERTS_CRON, every 5 minutes). Runs in its own invocation, apart from the price keeper. Reads every
 * market once and each subscriber's positions in batched multicalls, then messages the chats whose positions crossed
 * below their threshold. A failed send leaves the state untouched, so it is retried next run. A subscription whose
 * wallet holds a position is renewed when it nears its end (SUB_TTL_S), and one stored without a TTL gets one. Logs
 * name chats by chatTag, never by id.
 */
export async function runAlerts(env: Env, nowMs = Date.now()): Promise<AlertsRunSummary> {
  const startedAt = Date.now();
  const s: AlertsRunSummary = { startedAt, durationMs: 0, subscriptions: 0, alerted: 0, dropped: 0, errors: [] };
  const done = (skipped?: string): AlertsRunSummary => {
    const summary = { ...s, durationMs: Date.now() - startedAt, ...(skipped && { skipped }) };
    console.log(formatAlertsSummary(summary));
    return summary;
  };

  const cfg = alertsConfig(env);
  if (!cfg) return done('alerts not configured');
  const d = alertsDeployment();
  if (!d) return done(`no Skate deployment for chain ${ALERTS_CHAIN_ID} in @skate/sdk`);

  const subs = await listSubscriptions(cfg.kv);
  s.subscriptions = subs.length;
  if (!subs.length) return done();

  const { byAddress, errors } = await readHealth(alertsClient(env), d, [...new Set(subs.map((x) => x.address))]);
  s.errors.push(...errors);

  for (const sub of subs) {
    const tag = chatTag(cfg.webhookSecret, sub.chatId);
    const positions = byAddress.get(sub.address) ?? [];
    const holds = positions.some((p) => p.open);
    const renew = sub.expiresAt === undefined || (holds && sub.expiresAt - nowMs < SUB_REFRESH_BEFORE_S * 1000);
    // No market read: keep every market's state.
    const check = positions.length ? checkSubscription(sub, positions, nowMs) : null;
    try {
      if (check?.alerts.length) {
        const sent = await sendMessage(cfg.botToken, sub.chatId, alertMessage(check.alerts));
        if (!sent.ok) {
          if (sent.gone) {
            await deleteSubscription(cfg.kv, sub.chatId);
            s.dropped++;
          } else s.errors.push(`chat ${tag}: ${sent.error}`);
          continue;
        }
        s.alerted++;
      }
      if (check?.changed || renew) await putSubscription(cfg.kv, { ...sub, below: check?.below ?? sub.below });
    } catch (err) {
      s.errors.push(`chat ${tag}: ${errorMessage(err)}`);
    }
  }
  return done();
}

export function formatAlertsSummary(s: AlertsRunSummary): string {
  const head = `[alerts] ${s.durationMs}ms`;
  if (s.skipped) return `${head}: skipped (${s.skipped})`;
  const errors = s.errors.length ? ` | ${s.errors.length} error(s): ${s.errors.slice(0, 3).join('; ')}` : '';
  return `${head}: ${s.subscriptions} subscription(s), ${s.alerted} alerted, ${s.dropped} dropped${errors}`;
}
