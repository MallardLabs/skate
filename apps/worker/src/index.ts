import { parseAssets, SUPPORTED_ASSETS } from './assets';
import type { Env } from './env';
import { getFunding } from './funding';
import { CORS_HEADERS, errorMessage, json } from './http';
import { runKeeper } from './keeper/run';
import { keeperStatus } from './keeper/status';

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, { status: 405 });

    const url = new URL(request.url);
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

        case '/v1/keeper/status':
          return json(await keeperStatus(env, ctx), { maxAge: 15 });

        default:
          return json({ error: 'Not found' }, { status: 404 });
      }
    } catch (err) {
      console.error('[worker]', url.pathname, err);
      return json({ error: errorMessage(err) }, { status: 500 });
    }
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(
      runKeeper(env).catch((err) => {
        console.error('[keeper] run crashed:', err);
      }),
    );
  },
} satisfies ExportedHandler<Env>;
