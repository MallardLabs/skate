/**
 * Where fills or opens are offered, the app says when the keeper holds chunk fills: a session market (v9 NVDA, MSTR)
 * outside its exchange session, or the sequencer behind or just back (B:I-6).
 */
import { accountAbi } from "@skate/sdk";
import { encodeErrorResult } from "viem";
import { describe, expect, it } from "vitest";
import { friendlyError } from "./errors";
import { calendarRanOut, chainLag, chunksHeld, CHUNKS_PAUSED, fillPause, nextOpen, readSequencer } from "./hours";

describe("why chunk fills wait (B:I-6)", () => {
  it("waits for the market on a session market while the session is closed", () => {
    expect(fillPause({ session: true, sessionClosed: true, sequencer: null })).toBe("Fills resume when the market opens.");
    // A market without exchange hours, or the session open: nothing to say.
    expect(fillPause({ session: false, sessionClosed: true, sequencer: null })).toBeNull();
    expect(fillPause({ session: true, sessionClosed: false, sequencer: null })).toBeNull();
  });

  it("waits for the chain while the sequencer is behind, and for an hour after it's back", () => {
    expect(fillPause({ session: false, sessionClosed: null, sequencer: { fill: false, down: true } })).toBe("Fills resume when the chain catches up.");
    expect(fillPause({ session: false, sessionClosed: null, sequencer: { fill: false, down: false } })).toBe("Fills resume within the hour.");
    expect(fillPause({ session: false, sessionClosed: null, sequencer: { fill: true, down: false } })).toBeNull();
  });

  it("warns opens while the chain is behind or just back", () => {
    expect(chainLag({ fill: false, down: true })).toBe("Chain is behind. Prices may lag.");
    expect(chainLag({ fill: false, down: false })).toBe("Chain just caught up. Prices may lag.");
    expect(chainLag({ fill: true, down: false })).toBeNull();
    expect(chainLag(null)).toBeNull();
  });

  it("reads the sequencer from the keeper's status, when it reports one", () => {
    expect(readSequencer({ sequencer: { fill: false, down: true, reason: "sequencer 7 min behind" } })).toEqual({ fill: false, down: true });
    expect(readSequencer({ feeds: [] })).toBeNull();
    expect(readSequencer({ sequencer: { fill: "yes" } })).toBeNull();
    expect(readSequencer(null)).toBeNull();
  });
});

describe("when a stock market next opens: the session calendar and the factory's holidays (2026-10-24 lead 13)", () => {
  const at = (d: number, h: number) => Date.UTC(2026, 9, d, h); // October 2026, EDT
  const sec = (ms: number) => ms / 1000;
  // A Monday holiday as the factory schedules it: from the weekend's start, Saturday 00:00 UTC, to Tuesday 02:00 UTC.
  const monday = { from: sec(at(10, 0)), until: sec(at(13, 2)) };

  it("follows the 24/5 session without closures", () => {
    expect(nextOpen(at(7, 15))).toBeNull(); // Wednesday
    expect(nextOpen(at(10, 15))).toBe(at(12, 0)); // Saturday: Sunday 20:00 EDT
  });

  it("stays closed through a holiday closure, weekend included", () => {
    expect(nextOpen(at(12, 15), [monday])).toBe(at(13, 2)); // the holiday, a weekday in the calendar
    expect(nextOpen(at(10, 15), [monday])).toBe(at(13, 2)); // the Saturday before it
    expect(nextOpen(at(13, 3), [monday])).toBeNull();
  });

  it("opens with the next session when a closure ends in a weekend", () => {
    const friday = { from: sec(at(9, 0)), until: sec(at(10, 0)) };
    expect(nextOpen(at(9, 12), [friday])).toBe(at(12, 0));
  });
});

describe("no chunk orders on a stock market once its holiday calendar runs out (2026-10-29 HE-3, S-12)", () => {
  const END = 1_830_000_000n;

  it("holds chunks back on a session market from calendarEnd on, and when no calendar is set", () => {
    expect(calendarRanOut({ session: true, calendarEnd: END, now: Number(END) - 1 })).toBe(false);
    expect(calendarRanOut({ session: true, calendarEnd: END, now: Number(END) })).toBe(true);
    expect(calendarRanOut({ session: true, calendarEnd: 0n, now: 1_790_000_000 })).toBe(true);
  });

  it("leaves markets without exchange hours alone, and doesn't guess before the calendar is read", () => {
    expect(calendarRanOut({ session: false, calendarEnd: 0n, now: 1_790_000_000 })).toBe(false);
    expect(calendarRanOut({ session: true, calendarEnd: null, now: 1_790_000_000 })).toBe(false);
  });

  it("says the same thing before signing as v11's refusal does after", () => {
    const refused = Object.assign(new Error("execution reverted"), { cause: { data: encodeErrorResult({ abi: accountAbi, errorName: "SessionClosed" }) } });
    expect(friendlyError(refused, { symbol: "NVDA", chunks: true })).toBe(`${CHUNKS_PAUSED} Trade now instead.`);
  });
});

describe("chunks wait for the calendar to be read on a stock market (2026-10-29 N-5)", () => {
  const now = 1_790_000_000;

  it("offers no chunks on a session market until calendarEnd is known", () => {
    expect(chunksHeld({ session: true, calendarEnd: null, now })).toBe("unread");
    expect(chunksHeld({ session: true, calendarEnd: BigInt(now + 86_400), now })).toBeNull();
    expect(chunksHeld({ session: true, calendarEnd: BigInt(now), now })).toBe("calendar");
  });

  it("holds nothing back on a market without exchange hours, or on a factory with no calendar end (before v10)", () => {
    expect(chunksHeld({ session: false, calendarEnd: null, now })).toBeNull();
    expect(chunksHeld({ session: true, calendarEnd: "none", now })).toBeNull();
  });
});
