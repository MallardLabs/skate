import type { Env } from '../env';
import { errorMessage } from '../http';
import { alertsClient, alertsDeployment, readHealth } from './chain';
import { ALERTS_CHAIN_ID, alertsConfig } from './config';
import { alertMessage, checkSubscription } from './rules';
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
 * below their threshold. A failed send leaves the state untouched, so it is retried next run.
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
    const positions = byAddress.get(sub.address);
    if (!positions?.length) continue;
    const check = checkSubscription(sub, positions, nowMs);
    try {
      if (check.alerts.length) {
        const sent = await sendMessage(cfg.botToken, sub.chatId, alertMessage(check.alerts));
        if (!sent.ok) {
          if (sent.gone) {
            await deleteSubscription(cfg.kv, sub.chatId);
            s.dropped++;
          } else s.errors.push(`chat ${sub.chatId}: ${sent.error}`);
          continue;
        }
        s.alerted++;
      }
      if (check.changed) await putSubscription(cfg.kv, { ...sub, below: check.below });
    } catch (err) {
      s.errors.push(`chat ${sub.chatId}: ${errorMessage(err)}`);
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
