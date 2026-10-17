import { ALERTS_CRON } from './alerts/config';
import { alertsConfigResponse, linkTelegram, telegramWebhook } from './alerts/routes';
import { runAlerts } from './alerts/run';
import { parseAssets, SUPPORTED_ASSETS } from './assets';
import type { Env } from './env';
import { getFunding } from './funding';
import { CORS_HEADERS, errorMessage, json } from './http';
import { runChunks } from './chunks/run';
import { runTrims } from './trims/run';
import { runFeeCheckpoints } from './fees/run';
import { runKeeper } from './keeper/run';
import { keeperStatus } from './keeper/status';
import { runRates } from './rates/run';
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
    // The rate keeper shares the keeper's key, so it runs once the price keeper's transactions have landed (no nonce
    // races), and in its own catch: nothing it does can stop or fail a price update.
    ctx.waitUntil(
      (async () => {
        await runKeeper(env).catch((err) => {
          console.error('[keeper] run crashed:', err);
        });
        // Gentle trims for positions sliding toward liquidation, before anything that could hold them up.
        await runTrims(env).catch((err) => {
          console.error('[trims] run crashed:', err);
        });
        // Debt repaid outside an account stops counting toward skate9's fee as soon as it's seen.
        await runFeeCheckpoints(env).catch((err) => {
          console.error('[fees] run crashed:', err);
        });
        // Chunk orders fill once the pools are pulled back to the oracle (each run has a time budget).
        await runChunks(env).catch((err) => {
          console.error('[chunks] run crashed:', err);
        });
        await runRates(env).catch((err) => {
          console.error('[rates] run crashed:', err);
        });
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
