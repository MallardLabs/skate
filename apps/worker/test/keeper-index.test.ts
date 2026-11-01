import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/keeper/status', () => ({
  keeperStatus: async () => {
    throw new Error('read failed at https://rpc.example/key-0123456789abcdef with 0x' + 'ab'.repeat(32));
  },
}));

const { default: worker } = await import('../src/index');

const get = (path: string, method = 'GET') =>
  worker.fetch!(new Request(`https://skate-worker.test${path}`, { method }) as never, {}, { waitUntil: () => {}, passThroughOnException: () => {} } as never);

afterEach(() => vi.restoreAllMocks());

describe('the Worker fetch handler', () => {
  it('answers a crash with "Internal error" and logs the detail (A:H644)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await get('/v1/keeper/status');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal error' });
    expect(String(logged.mock.calls[0]?.[2])).toContain('read failed');
  });

  it("logs a crash without the RPC's URL or a key (2026-10-29 final HW-3)", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await get('/v1/keeper/status');
    const out = logged.mock.calls.flat().map((a) => (a instanceof Error ? `${a.stack}\n${a.message}` : String(a))).join('\n');
    expect(out).toContain('read failed');
    expect(out).not.toContain('key-0123456789abcdef');
    expect(out).not.toContain('ab'.repeat(32));
  });

  it('routes every /v1/alerts/ path to the alert routes, which check their own methods', async () => {
    const nonce = await get('/v1/alerts/telegram/nonce');
    expect(nonce.status).toBe(503);
    expect(await nonce.json()).toEqual({ error: 'Telegram alerts are not configured' });
    expect((await get('/v1/alerts/config')).status).toBe(200);
    expect((await get('/v1/alerts/nope')).status).toBe(404);
  });

  it('still refuses other methods elsewhere', async () => {
    expect((await get('/v1/markets', 'POST')).status).toBe(405);
  });
});
