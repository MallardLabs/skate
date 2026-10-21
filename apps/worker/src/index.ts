import { ALERTS_CRON } from './alerts/config';
import { alertsConfigResponse, linkTelegram, telegramWebhook } from './alerts/routes';
import { runAlerts } from './alerts/run';
import { parseAssets, SUPPORTED_ASSETS } from './assets';
import type { Env } from './env';
import { getFunding } from './funding';
import { CORS_HEADERS, errorMessage, json } from './http';
import { runChunks } from './chunks/run';
import { runTrims } from './trims/run';
import { runKeeper } from './keeper/run';
import { getMarketRates } from './markets';
import { keeperStatus } from './keeper/status';
import { runRates } from './rates/run';
import { runVaultRates } from './vaults/run';
import { getYields } from './yields';

/** Routes that take a POST body. Everything else is GET/HEAD only. */
const POST_ROUTES = new Set(['/v1/alerts/telegram/link', '/v1/alerts/telegram/webhook']);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);
    const allowed = POST_ROUTES.has(url.pathname) ? ['POST'] : ['GET', 'HEAD'];
    if (!allowed.includes(request.method)) return json({ error: 'Method not allowed' }, { status: 405 });

    try {
      switch (url.pathname) {
        case '/':
        case '/v1/health':
          return json({ ok: true, service: 'skate-worker', time: Date.now() });

        case '/v1/funding': {
          const { assets, unknown } = parseAssets(url.searchParams.get('assets'));
          if (unknown.length) {
            return json({ error: `Unsupported asset(s): ${unknown.join(', ')}`, supported: SUPPORTED_ASSETS }, { status: 400 });
          }
          return json(await getFunding(assets, ctx), { maxAge: 60 });
        }

        case '/v1/yields':
          return json(await getYields(env, ctx), { maxAge: 300 });

        case '/v1/markets':
          return json(await getMarketRates(env, ctx), { maxAge: 15 });

        case '/v1/keeper/status':
          return json(await keeperStatus(env, ctx), { maxAge: 15 });

        case '/v1/alerts/config':
          return json(alertsConfigResponse(env), { maxAge: 60 });

        case '/v1/alerts/telegram/link':
          return await linkTelegram(request, env);

        case '/v1/alerts/telegram/webhook':
          return await telegramWebhook(request, env);

        default:
          return json({ error: 'Not found' }, { status: 404 });
      }
    } catch (err) {
      console.error('[worker]', url.pathname, err);
      return json({ error: errorMessage(err) }, { status: 500 });
    }
  },

  async scheduled(controller, env, ctx): Promise<void> {
    // Each cron trigger is its own invocation, so the alerts can't hold up or break a keeper run.
    if (controller.cron === ALERTS_CRON) {
      ctx.waitUntil(
        runAlerts(env, controller.scheduledTime).catch((err) => {
          console.error('[alerts] run crashed:', err);
        }),
      );
      return;
    }
    // Every step shares the keeper's key, so they run one after another (no nonce races), each in its own catch:
    // nothing one does can stop or fail the next. Each bounds its own time (trims 20 s, chunks 30 s, a receipt
    // 20 s), so one slow step can't hold up the rest for long.
    ctx.waitUntil(
      (async () => {
        await step('keeper', () => runKeeper(env));
        // Testnet vault markets follow their mainnet vault's savings rate.
        await step('vaults', () => runVaultRates(env));
        // Gentle trims for positions sliding toward liquidation, before anything that could hold them up.
        await step('trims', () => runTrims(env));
        // Chunk orders fill once the pools are pulled back to the oracle.
        await step('chunks', () => runChunks(env));
        await step('rates', () => runRates(env));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;

/** Runs one cron step: logs a crash instead of throwing, and flags a step that ran past a minute. */
async function step(name: string, run: () => Promise<unknown>): Promise<void> {
  const started = Date.now();
  try {
    await run();
  } catch (err) {
    console.error(`[${name}] run crashed:`, err);
  }
  const ms = Date.now() - started;
  if (ms > 60_000) console.warn(`[${name}] took ${Math.round(ms / 1000)} s`);
}
