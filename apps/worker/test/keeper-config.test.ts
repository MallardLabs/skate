import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { AlertsSignedBody } from '../src/alerts/message';
import type { Env } from '../src/env';
import type { AlertsLinkRequest } from '../src/types';

/** wrangler.jsonc without its comments (a // inside a string, as in a URL, stays). */
function readJsonc(path: string): Record<string, unknown> {
  const text = readFileSync(path, 'utf8');
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

// A path, not a URL: the global URL here is workers-types', which node:fs's signatures don't take.
const config = readJsonc(join(dirname(fileURLToPath(import.meta.url)), '../wrangler.jsonc'));

describe('wrangler.jsonc', () => {
  it('serves no preview URLs, which would run old versions with their old code (A:H681, B:NV-9)', () => {
    expect(config.preview_urls).toBe(false);
    expect(config.workers_dev).toBe(true);
  });

  it('binds the Workers rate limiter the alert routes use (B:L-40, A:H642)', () => {
    expect(config.ratelimits).toEqual([{ name: 'ALERTS_LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } }]);
    expectTypeOf<Env['ALERTS_LIMITER']>().toEqualTypeOf<RateLimit | undefined>();
  });

  it('keeps keys out of its vars', () => {
    const vars = config.vars as Record<string, string>;
    for (const name of ['KEEPER_PK', 'KEEPER_FILL_PK', 'KEEPER_RPC_URL', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET']) expect(vars[name]).toBeUndefined();
    for (const url of [vars.MAINNET_RPC_URL, vars.TESTNET_RPC_URL]) for (const u of url!.split(',')) expect(new URL(u).search + new URL(u).pathname).toMatch(/^\/?$/);
  });
});

describe('types.ts', () => {
  it("describes the alert link body the routes take (the worker-http agent's request)", () => {
    expectTypeOf<AlertsLinkRequest>().toEqualTypeOf<AlertsSignedBody>();
  });
});
