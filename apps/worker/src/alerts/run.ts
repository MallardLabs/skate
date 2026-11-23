import type { Address } from 'viem';
import type { Env } from '../env';
import { errorMessage } from '../http';
import { alertsChains, alertsClient, readHealth } from './chain';
import {
  ALERTS_CHAIN_IDS,
  ALERTS_MAX_SENDS,
  ALERTS_READ_BUDGET_MS,
  ALERTS_READ_SLICE,
  ALERTS_RUN_BUDGET_MS,
  alertsConfig,
  CHANGE_TTL_S,
  MAX_SEND_FAILURES,
  moveHintsOn,
  SEND_BACKOFF_MAX_MS,
  SEND_BACKOFF_MS,
  SUB_REFRESH_BEFORE_S,
} from './config';
import { alertMessage, chatTag, checkSubscription, type PositionHealth } from './rules';
import {
  applyChanges,
  deleteSubscription,
  getRunState,
  listSubscriptions,
  moveSubscription,
  putRunState,
  putSubscription,
  stillStored,
  type ListedSubscription,
  type RunState,
  type Subscription,
} from './store';
import { sendMessage } from './telegram';

export interface AlertsRunSummary {
  /** Unix ms. */
  startedAt: number;
  durationMs: number;
  subscriptions: number;
  /** Chats messaged this run. */
  alerted: number;
  /** Subscriptions removed because the chat blocked the bot, no longer exists or kept failing, or the wallet turned them off. */
  dropped: number;
  /** Subscriptions with an alert due that this run left for the next: its budget ran out, or Telegram asked to wait. */
  deferred: number;
  errors: string[];
  /** Set when the run did nothing (alerts not configured, no deployment). */
  skipped?: string;
}

export interface RunLimits {
  /** Telegram sends per run (ALERTS_MAX_SENDS). */
  maxSends: number;
  /** No send starts this long after the reads are done (ALERTS_RUN_BUDGET_MS). */
  budgetMs: number;
}

/**
 * The alerts run, every ALERTS_EVERY_MIN minutes. Reads every market once on every chain alerts watch, and each
 * subscriber's positions there in batched multicalls, then messages the chats whose positions crossed below their
 * threshold. A chain that can't be read keeps its markets' alert state, as a market that can't be read does.
 *
 * Under pressure it stays bounded and fair: reads of ALERTS_READ_SLICE wallets at a time for ALERTS_READ_BUDGET_MS, at
 * most `maxSends` sends and `budgetMs` per run, private chats before groups, and the wallets and each kind of chat
 * starting where the last run left off (RunState in KV, written only when it changes). A send that fails leaves the
 * alert due: the chat waits SEND_BACKOFF_MS, doubling each time, and is dropped after MAX_SEND_FAILURES in a row. A
 * 429 stops all sends until its retry_after. A group that became a supergroup is followed.
 * A subscription whose wallet holds a position is renewed when it nears its end (SUB_TTL_S), and one stored without a
 * TTL gets one. Every write and send first checks the subscription is still as listed (stillStored), so a /stop or a
 * signed change made while the run reads stands. Logs name chats by chatTag, never by id.
 */
export async function runAlerts(env: Env, nowMs = Date.now(), limits: Partial<RunLimits> = {}): Promise<AlertsRunSummary> {
  const { maxSends, budgetMs } = { maxSends: ALERTS_MAX_SENDS, budgetMs: ALERTS_RUN_BUDGET_MS, ...limits };
  const startedAt = Date.now();
  const s: AlertsRunSummary = { startedAt, durationMs: 0, subscriptions: 0, alerted: 0, dropped: 0, deferred: 0, errors: [] };
  const done = (skipped?: string): AlertsRunSummary => {
    const summary = { ...s, durationMs: Date.now() - startedAt, ...(skipped && { skipped }) };
    console.log(formatAlertsSummary(summary));
    return summary;
  };

  const cfg = alertsConfig(env);
  if (!cfg) return done('alerts not configured');
  const chains = alertsChains();
  if (!chains.length) return done(`no Skate deployment for chains ${ALERTS_CHAIN_IDS.join(', ')} in @skate/sdk`);

  const listed = await listSubscriptions(cfg.kv);
  s.subscriptions = listed.length;
  // A signed unlink or level change may have missed a subscription linked just before it: list() lags new keys. Its
  // delete or write goes ahead only while the subscription is still as listed, so a /stop or a new link stands.
  const subs: ListedSubscription[] = [];
  for (const sub of listed) {
    if (sub.linkedAt === undefined || sub.linkedAt <= nowMs - CHANGE_TTL_S * 1000) {
      subs.push(sub);
      continue;
    }
    try {
      const settled = await applyChanges(cfg.kv, sub);
      if (settled === sub) {
        subs.push(sub);
        continue;
      }
      if (!(await stillStored(cfg.kv, sub))) continue; // changed since the list: the next run reads it as it is now
      if (!settled) {
        await deleteSubscription(cfg.kv, sub.chatId);
        s.dropped++;
        continue;
      }
      await putSubscription(cfg.kv, settled, nowMs);
      subs.push(settled);
    } catch (err) {
      s.errors.push(`chat ${chatTag(cfg.webhookSecret, sub.chatId)}: ${errorMessage(err)}`);
      subs.push(sub);
    }
  }
  if (!subs.length) return done();

  const state = await getRunState(cfg.kv);
  // Each chain reads the wallets on its own, in a fixed order from where its last run's reads stopped, a slice at a
  // time until the read budget is spent, so a chain whose RPCs hang only holds back its own readings. A wallet a chain
  // left over has no reading there this run, so its alert state on that chain's markets is kept, and it is read first
  // there next run: the cursor is that wallet, not its place, as wallets before it leave between runs.
  const wallets = [...new Set(subs.map((x) => x.address))].sort();
  const readsFrom = Date.now();
  const reads = await Promise.all(
    chains.map(async ({ chain, d }) => {
      const client = alertsClient(env, chain);
      const saved = state.walletStarts[chain.id];
      const from = saved === undefined ? 0 : Math.max(0, wallets.findIndex((w) => w >= saved));
      const order = [...wallets.slice(from), ...wallets.slice(0, from)];
      const byAddress = new Map<string, PositionHealth[]>();
      const errors: string[] = [];
      let read = 0;
      do {
        const slice = order.slice(read, read + ALERTS_READ_SLICE);
        const r = await readHealth(client, d, slice, chain).catch((err: unknown) => ({
          byAddress: new Map<string, never[]>(),
          errors: [`chain ${chain.id}: ${errorMessage(err)}`],
        }));
        errors.push(...r.errors);
        for (const [address, list] of r.byAddress) byAddress.set(address, list);
        read += slice.length;
      } while (read < order.length && Date.now() - readsFrom < ALERTS_READ_BUDGET_MS);
      return { chain, byAddress, errors, next: read < order.length ? order[read]! : null };
    }),
  );
  // Each wallet's readings on every chain read it: market keys, prefixed with the chain off Robinhood Chain testnet.
  const byAddress = new Map<string, PositionHealth[]>();
  const walletStarts: Record<string, Address> = {};
  for (const r of reads) {
    s.errors.push(...r.errors);
    for (const [address, list] of r.byAddress) byAddress.set(address, [...(byAddress.get(address) ?? []), ...list]);
    if (r.next) walletStarts[r.chain.id] = r.next;
  }

  const hints = moveHintsOn(env);
  let pauseUntil = state.pauseUntil !== undefined && state.pauseUntil > nowMs ? state.pauseUntil : undefined;
  let sends = 0;
  // The time budget counts from here: reads that ran slow (a hung RPC, then its fallback) still leave time to send.
  const sendsFrom = Date.now();

  /** One subscription. True when it had an alert due that must wait for a later run. */
  const handle = async (sub: ListedSubscription): Promise<boolean> => {
    const tag = chatTag(cfg.webhookSecret, sub.chatId);
    const positions = byAddress.get(sub.address) ?? [];
    const renew = sub.expiresAt === undefined || (positions.some((p) => p.open) && sub.expiresAt - nowMs < SUB_REFRESH_BEFORE_S * 1000);
    // No market read: keep every market's state.
    const check = positions.length ? checkSubscription(sub, positions, nowMs, { hints }) : null;
    // What this run writes is `sub` as listed, changed: only while that is still what's stored, so a /stop, an unlink
    // or a level change that landed while the chain was read (or the message went out) stands.
    let listed: Subscription = sub;
    const write = async (next: Subscription) => {
      if (await stillStored(cfg.kv, listed)) await putSubscription(cfg.kv, next);
    };
    const keep = async () => {
      if (renew) await write(sub);
    };

    if (!check?.alerts.length && !check?.nudges.length) {
      if (check?.changed || renew) await write({ ...sub, below: check?.below ?? sub.below, ...(check && { moved: check.moved }) });
      return false;
    }
    // An alert is due. Until it is sent, `below` and `moved` stay as they were, so it is still due next run.
    if (sub.retryAt !== undefined && sub.retryAt > nowMs) {
      await keep(); // backing off
      return false;
    }
    if (pauseUntil !== undefined || sends >= maxSends || Date.now() - sendsFrom >= budgetMs) {
      await keep();
      return true;
    }
    // Not to a chat that has turned its alerts off since the list, nor at a level its wallet has changed since.
    if (!(await stillStored(cfg.kv, sub))) return false;

    let chatId = sub.chatId;
    sends++;
    const text = alertMessage(check.alerts, check.nudges);
    let sent = await sendMessage(cfg.botToken, chatId, text);
    if (!sent.ok && sent.migrateTo !== undefined) {
      await moveSubscription(cfg.kv, chatId, sent.migrateTo);
      chatId = sent.migrateTo;
      listed = { ...sub, chatId };
      sends++;
      sent = await sendMessage(cfg.botToken, chatId, text);
    }
    if (sent.ok) {
      s.alerted++;
      const next: Subscription = {
        address: sub.address,
        threshold: sub.threshold,
        chatId,
        below: check.below,
        moved: check.moved,
        ...(sub.linkedAt !== undefined && { linkedAt: sub.linkedAt }),
      };
      await write(next);
      return false;
    }
    if (sent.gone) {
      await deleteSubscription(cfg.kv, chatId);
      s.dropped++;
      return false;
    }
    if (sent.retryAfter !== undefined) {
      pauseUntil = nowMs + sent.retryAfter * 1000;
      s.errors.push(`telegram rate limited for ${sent.retryAfter} s`);
      await keep();
      return true;
    }
    s.errors.push(`chat ${tag}: ${sent.error}`);
    const fails = (sub.fails ?? 0) + 1;
    if (fails >= MAX_SEND_FAILURES) {
      await deleteSubscription(cfg.kv, chatId);
      s.dropped++;
      return false;
    }
    const retryAt = nowMs + Math.min(SEND_BACKOFF_MS * 2 ** (fails - 1), SEND_BACKOFF_MAX_MS);
    await write({ ...sub, chatId, fails, retryAt });
    return false;
  };

  const byId = (a: Subscription, b: Subscription) => a.chatId - b.chatId;
  const passes = [
    { key: 'privateStart', subs: subs.filter((x) => x.chatId > 0).sort(byId) },
    { key: 'groupStart', subs: subs.filter((x) => x.chatId < 0).sort(byId) },
  ] as const;
  const next: RunState = { privateStart: 0, groupStart: 0, walletStarts };
  for (const pass of passes) {
    const n = pass.subs.length;
    const start = n ? state[pass.key] % n : 0;
    let firstDeferred: number | null = null;
    for (let k = 0; k < n; k++) {
      const i = (start + k) % n;
      try {
        if (await handle(pass.subs[i]!)) {
          s.deferred++;
          firstDeferred ??= i;
        }
      } catch (err) {
        s.errors.push(`chat ${chatTag(cfg.webhookSecret, pass.subs[i]!.chatId)}: ${errorMessage(err)}`);
      }
    }
    next[pass.key] = firstDeferred ?? 0;
  }
  if (pauseUntil !== undefined) next.pauseUntil = pauseUntil;
  const starts = (w: Record<string, string>) => JSON.stringify(Object.entries(w).sort());
  const moved =
    (['privateStart', 'groupStart', 'pauseUntil'] as const).some((k) => next[k] !== state[k]) ||
    starts(next.walletStarts) !== starts(state.walletStarts);
  if (moved) {
    await putRunState(cfg.kv, next).catch((err: unknown) => s.errors.push(`run state: ${errorMessage(err)}`));
  }
  return done();
}

export function formatAlertsSummary(s: AlertsRunSummary): string {
  const head = `[alerts] ${s.durationMs}ms`;
  if (s.skipped) return `${head}: skipped (${s.skipped})`;
  const errors = s.errors.length ? ` | ${s.errors.length} error(s): ${s.errors.slice(0, 3).join('; ')}` : '';
  const deferred = s.deferred ? `, ${s.deferred} deferred` : '';
  return `${head}: ${s.subscriptions} subscription(s), ${s.alerted} alerted, ${s.dropped} dropped${deferred}${errors}`;
}
