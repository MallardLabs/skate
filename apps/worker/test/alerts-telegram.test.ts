import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendMessage } from '../src/alerts/telegram';

// sendMessage's URL holds the bot token. Whatever goes wrong, the error it reports (which runAlerts logs) must not
// carry it, and a redirect must not carry the request (and its token-bearing path) anywhere else.

const TOKEN = '123456:SECRET-bot-token_xyz';
afterEach(() => vi.restoreAllMocks());

describe('sendMessage', () => {
  it("doesn't follow redirects", async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }));
    const r = await sendMessage(TOKEN, 42, 'hi');
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
    expect(r).toEqual({ ok: false, error: 'HTTP 302', gone: false });
  });

  it('keeps the token out of a thrown error, with or without the URL scheme', async () => {
    for (const message of [
      `Fetch API cannot load: https://api.telegram.org/bot${TOKEN}/sendMessage`,
      `connect failed for api.telegram.org/bot${TOKEN}/sendMessage`,
      `bad header ${TOKEN}`,
    ]) {
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError(message));
      const r = await sendMessage(TOKEN, 42, 'hi');
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain('SECRET');
    }
  });

  it("keeps the token out of Telegram's own description", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ ok: false, description: `Unauthorized: bot${TOKEN} is not valid` }, { status: 401 }),
    );
    const r = await sendMessage(TOKEN, 42, 'hi');
    expect(JSON.stringify(r)).not.toContain('SECRET');
    expect(r).toMatchObject({ ok: false, error: 'Unauthorized: bot<token> is not valid' });
  });
});
