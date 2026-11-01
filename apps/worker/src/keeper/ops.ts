// What the operator hears about: every alert is logged ('[ops]', for log-based alerting), and sent to the operator's
// Telegram chat (KEEPER_ALERT_CHAT, through the alert bot) at most once per alert per OPS_ALERT_EVERY_MS.
import { sendMessage } from '../alerts/telegram';
import type { Env } from '../env';
import { logError } from '../http';
import type { KeeperStore } from '../state';

/** Below this the keeper's ETH is reported low: about half a day of feeds, trims and fills at testnet's usual burn. */
export const KEEPER_ETH_LOW_WEI = 1_500_000_000_000_000n;
/** Below this the chunk filler stops, so the feeds and trims keep the gas they need. */
export const KEEPER_ETH_FLOOR_WEI = 500_000_000_000_000n;
/** An alert that stays true is sent again after this long. */
export const OPS_ALERT_EVERY_MS = 60 * 60_000;
const SENT_KEY = 'ops:alerted:v1';

export interface OpsAlert {
  /** What it is about; one message per key per OPS_ALERT_EVERY_MS. */
  key: string;
  text: string;
  /** How often it is sent again while it stays true (OPS_ALERT_EVERY_MS unless set). */
  everyMs?: number;
}

/** The operator's Telegram chat id, when KEEPER_ALERT_CHAT and the bot token are both set. */
function operatorChat(env: Pick<Env, 'KEEPER_ALERT_CHAT' | 'TELEGRAM_BOT_TOKEN'>): { chatId: number; token: string } | null {
  const chatId = Number(env.KEEPER_ALERT_CHAT?.trim());
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  return Number.isSafeInteger(chatId) && chatId !== 0 && token ? { chatId, token } : null;
}

/** Logs each alert, and sends the ones not sent in the last OPS_ALERT_EVERY_MS. Never throws. */
export async function alertOperator(env: Env, store: KeeperStore, alerts: readonly OpsAlert[], nowMs = Date.now()): Promise<void> {
  if (alerts.length === 0) return;
  for (const a of alerts) console.error(`[ops] ${a.text}`);
  const chat = operatorChat(env);
  if (!chat) return;
  try {
    const sent = (await store.get<Record<string, number>>(SENT_KEY)) ?? {};
    let changed = false;
    for (const a of alerts) {
      if (nowMs - (sent[a.key] ?? 0) < (a.everyMs ?? OPS_ALERT_EVERY_MS)) continue;
      const r = await sendMessage(chat.token, chat.chatId, a.text);
      if (!r.ok) {
        console.error('[ops] alert not sent:', r.error);
        continue;
      }
      sent[a.key] = nowMs;
      changed = true;
    }
    if (changed) {
      for (const [k, at] of Object.entries(sent)) if (nowMs - at > 7 * 86_400_000) delete sent[k];
      await store.put(SENT_KEY, sent, 7 * 86_400);
    }
  } catch (err) {
    console.error('[ops] alerts failed:', logError(err));
  }
}

/** A wei amount as ETH, to 4 decimals. */
export const eth = (wei: bigint) => Number(wei / 10n ** 14n) / 1e4;
