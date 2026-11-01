import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALENDAR_WARN_S, calendarAlert } from '../src/chunks/run';
import { alertOperator } from '../src/keeper/ops';
import { keeperStore } from '../src/state';
import { asKv, fakeKv } from './fake-kv';

// v10 stops keeper fills on stock markets once the factory's holiday calendar runs out (calendarEnd), so the operator
// hears about it a month ahead, once a day, and again once it has.

const END = 1_829_700_000; // 2027-12-25 02:00 UTC, the end of the calendar sent with v10

afterEach(() => vi.restoreAllMocks());

describe('calendarAlert', () => {
  it('says nothing more than a month ahead', () => {
    expect(calendarAlert(BigInt(END), END - CALENDAR_WARN_S - 1)).toBeNull();
  });

  it("says, once a day, when calendarEnd can't be read (2026-10-29 final F-11)", () => {
    expect(calendarAlert(null, END)).toEqual({
      key: 'chunks:calendarUnread',
      text: "Can't read when the holiday calendar runs out. Check calendarEnd.",
      everyMs: 86_400_000,
    });
  });

  it('warns from a month ahead, and says fills stopped once it ran out', () => {
    expect(calendarAlert(BigInt(END), END - CALENDAR_WARN_S)?.text).toBe(
      'The holiday calendar runs out on 2027-12-25, and stock fills stop then. Run SetClosures.',
    );
    expect(calendarAlert(BigInt(END), END)?.text).toBe('Stock fills stopped: the holiday calendar ran out on 2027-12-25. Run SetClosures.');
    expect(calendarAlert(0n, END)?.text).toContain('ran out on 1970-01-01');
  });

  it('is sent once a day, not every hour', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
    const env = { KEEPER_ALERT_CHAT: '-1001234', TELEGRAM_BOT_TOKEN: '123:abc' } as never;
    const store = keeperStore({ KEEPER: asKv(fakeKv()) });
    const alert = calendarAlert(BigInt(END), END - 86_400)!;
    const t0 = 1_800_000_000_000;
    await alertOperator(env, store, [alert], t0);
    await alertOperator(env, store, [alert], t0 + 2 * 3_600_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await alertOperator(env, store, [alert], t0 + 86_400_000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
