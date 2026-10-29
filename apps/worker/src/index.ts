import { alertsFetch } from './alerts/routes';
import { parseAssets, SUPPORTED_ASSETS } from './assets';
import type { Env } from './env';
import { getFunding } from './funding';
import { readForecast } from './funding/forecast';
import { CORS_HEADERS, json } from './http';
import { runChain } from './keeper/schedule';
import { keeperStatus } from './keeper/status';
import { runMirrorChain } from './mirror/run';
import { getMarketRates } from './markets';
import { getYields } from './yields';

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);

    try {
      // The alert routes take POSTs and check their own methods (alerts/routes.ts).
      if (url.pathname.startsWith('/v1/alerts/')) return (await alertsFetch(request, env)) ?? json({ error: 'Not found' }, { status: 404 });
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, { status: 405 });

      switch (url.pathname) {
        case '/':
        case '/v1/health':
          return json({ ok: true, service: 'skate-worker', time: Date.now() });

        case '/v1/funding': {
          const { assets, unknown } = parseAssets(url.searchParams.get('assets'));
          if (unknown.length) {
            return json({ error: `Unsupported asset(s): ${unknown.join(', ')}`, supported: SUPPORTED_ASSETS }, { status: 400 });
          }
          return json(await getFunding(assets, ctx, env), { maxAge: 60 });
        }

        case '/v1/funding/forecast': {
          const f = await readForecast(env, ctx);
          return f.status === 'ok' ? json(f, { maxAge: 300 }) : json(f, { status: 503 });
        }

        case '/v1/yields':
          return json(await getYields(env, ctx), { maxAge: 300 });

        case '/v1/markets':
          return json(await getMarketRates(env, ctx), { maxAge: 15 });

        case '/v1/keeper/status':
          return json(await keeperStatus(env, ctx), { maxAge: 15 });

        default:
          return json({ error: 'Not found' }, { status: 404 });
      }
    } catch (err) {
      // The detail goes to the logs only: an error can carry an RPC URL, a request body or a key.
      console.error('[worker]', url.pathname, err);
      return json({ error: 'Internal error' }, { status: 500 });
    }
  },

  async scheduled(controller, env, ctx): Promise<void> {
    // One chain a minute (keeper/schedule.ts); the alerts are its last step every few minutes. The Base mirror keeper
    // signs on another chain (its own nonces), so it runs beside it under a lease of its own.
    ctx.waitUntil(runChain(env, controller.scheduledTime));
    ctx.waitUntil(runMirrorChain(env));
  },
} satisfies ExportedHandler<Env>;
