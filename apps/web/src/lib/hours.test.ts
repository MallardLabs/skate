/**
 * Where fills or opens are offered, the app says when the keeper holds chunk fills: a session market (v9 NVDA, MSTR)
 * outside its exchange session, or the sequencer behind or just back (B:I-6).
 */
import { accountAbi } from "@skate/sdk";
import { encodeErrorResult } from "viem";
import { describe, expect, it } from "vitest";
import { friendlyError } from "./errors";
import {
  calendarRanOut,
  chainLag,
  chunksHeld,
  CHUNKS_PAUSED,
  fillPause,
  fillsResumeIn,
  lastUsEquityClose,
  nextFillsOpen,
  nextOpen,
  readSequencer,
  reopensFor,
} from "./hours";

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
    expect(calendarRanOut({ session: true, calendarEnd: END, nowS: Number(END) - 1 })).toBe(false);
    expect(calendarRanOut({ session: true, calendarEnd: END, nowS: Number(END) })).toBe(true);
    expect(calendarRanOut({ session: true, calendarEnd: 0n, nowS: 1_790_000_000 })).toBe(true);
  });

  it("leaves markets without exchange hours alone, and doesn't guess before the calendar is read", () => {
    expect(calendarRanOut({ session: false, calendarEnd: 0n, nowS: 1_790_000_000 })).toBe(false);
    expect(calendarRanOut({ session: true, calendarEnd: null, nowS: 1_790_000_000 })).toBe(false);
  });

  it("says the same thing before signing as v11's refusal does after", () => {
    const refused = Object.assign(new Error("execution reverted"), { cause: { data: encodeErrorResult({ abi: accountAbi, errorName: "SessionClosed" }) } });
    expect(friendlyError(refused, { symbol: "NVDA", chunks: true })).toBe(`${CHUNKS_PAUSED} Trade now instead.`);
  });
});

describe("chunks wait for the calendar to be read on a stock market (2026-10-29 N-5)", () => {
  const now = 1_790_000_000;

  it("offers no chunks on a session market until calendarEnd is known", () => {
    expect(chunksHeld({ session: true, calendarEnd: null, nowS: now })).toBe("unread");
    expect(chunksHeld({ session: true, calendarEnd: BigInt(now + 86_400), nowS: now })).toBeNull();
    expect(chunksHeld({ session: true, calendarEnd: BigInt(now), nowS: now })).toBe("calendar");
  });

  it("holds nothing back on a market without exchange hours, or on a factory with no calendar end (before v10)", () => {
    expect(chunksHeld({ session: false, calendarEnd: null, nowS: now })).toBeNull();
    expect(chunksHeld({ session: true, calendarEnd: "none", nowS: now })).toBeNull();
    // A failed read holds as well, as its own state: the form says it couldn't check (2026-10-29 final R-5).
    expect(chunksHeld({ session: true, calendarEnd: "failed", nowS: now })).toBe("failed");
    expect(chunksHeld({ session: false, calendarEnd: "failed", nowS: now })).toBeNull();
  });
});

describe("when fills resume follows the factory's UTC window (2026-10-29 final D-17)", () => {
  const jan = (d: number, h: number, m = 0) => Date.UTC(2027, 0, d, h, m); // January 2027, EST
  const oct = (d: number, h: number) => Date.UTC(2026, 9, d, h); // October 2026, EDT

  it("counts down to Monday 02:00 UTC, when fills resume, not to the exchange's Sunday 20:00 New York", () => {
    expect(nextFillsOpen(oct(10, 15))).toBe(oct(12, 2));
    expect(nextFillsOpen(oct(12, 1))).toBe(oct(12, 2)); // Sunday 21:00 New York: the exchange is open, fills aren't yet
    expect(nextFillsOpen(oct(12, 2))).toBeNull();
  });

  it("closes at Saturday 00:00 UTC in winter too, an hour before New York's Friday 20:00", () => {
    expect(nextFillsOpen(jan(8, 23, 30))).toBeNull(); // Friday 18:30 New York
    expect(nextFillsOpen(jan(9, 0, 30))).toBe(jan(11, 2)); // Friday 19:30 New York: the factory has closed
  });
});

describe("'Market closed' follows New York's session; the factory's window only says when fills resume (N-13)", () => {
  const jan = (d: number, h: number, m = 0) => Date.UTC(2027, 0, d, h, m); // January 2027, EST
  const oct = (d: number, h: number) => Date.UTC(2026, 9, d, h); // October 2026, EDT

  it("calls the market open from Sunday 20:00 New York, while fills still wait for Monday 02:00 UTC", () => {
    expect(nextOpen(oct(12, 1))).toBeNull(); // Sunday 21:00 New York
    expect(fillsResumeIn(oct(12, 1))).toBe("1h 0m");
  });

  it("keeps a winter Friday open until 20:00 New York, though the factory closed at 19:00", () => {
    expect(nextOpen(jan(9, 0, 30))).toBeNull(); // Friday 19:30 New York
    expect(fillsResumeIn(jan(9, 0, 30))).toBe("2d 1h");
  });

  it("says when fills resume, once the factory's calendar is read", () => {
    const closed = { session: true, sessionClosed: true, sequencer: null };
    expect(fillPause({ ...closed, resumesIn: "1h 0m" })).toBe("Fills resume in 1h 0m.");
    expect(fillPause({ ...closed, reopens: "open", resumesIn: "1h 0m" })).toBe("Fills resume in 1h 0m.");
    // An order that ends first, or a calendar that runs out, still says so; unread, the plain words.
    expect(fillPause({ ...closed, reopens: "expires", resumesIn: "1h 0m" })).toBe("Ends before the market opens. Cancel to free the deposit.");
    expect(fillPause({ ...closed, resumesIn: null })).toBe("Fills resume when the market opens.");
  });
});

describe("the last close counts the factory's holidays (2026-10-29 final D-18)", () => {
  const oct = (d: number, h: number) => Date.UTC(2026, 9, d, h); // October 2026, EDT: the 14th is a Wednesday
  const sec = (ms: number) => ms / 1000;

  it("on a weekday holiday, is where the holiday's closure began", () => {
    const wednesday = { from: sec(oct(14, 0)), until: sec(oct(15, 2)) };
    expect(lastUsEquityClose(oct(14, 15), [wednesday])).toBe(oct(14, 0));
  });

  it("on a Monday holiday, is the Friday close before the weekend it joins", () => {
    const monday = { from: sec(oct(10, 0)), until: sec(oct(13, 2)) };
    expect(lastUsEquityClose(oct(12, 15), [monday])).toBe(oct(10, 0));
  });

  it("walks back through closures that overlap, to the earliest", () => {
    const early = { from: sec(oct(14, 17)), until: sec(oct(15, 2)) };
    const holiday = { from: sec(oct(15, 0)), until: sec(oct(16, 2)) };
    expect(lastUsEquityClose(oct(15, 12), [holiday, early])).toBe(oct(14, 17));
  });

  it("is unchanged without closures: the weekly close, or null in session", () => {
    expect(lastUsEquityClose(oct(10, 15))).toBe(oct(10, 0));
    expect(lastUsEquityClose(oct(14, 15))).toBeNull();
  });
});

describe("chunk holds and the island's wait text fail closed (2026-10-29 final F-05, F-06)", () => {
  const now = 1_790_000_000;

  it("holds chunks when the market's guard couldn't be read: its hours are unknown", () => {
    expect(chunksHeld({ session: false, guardUnknown: true, calendarEnd: "none", nowS: now })).toBe("guard");
    expect(chunksHeld({ session: false, guardUnknown: false, calendarEnd: "none", nowS: now })).toBeNull();
  });

  it("says a live order ends before the market opens, instead of promising fills", () => {
    const closed = { session: true, sessionClosed: true, sequencer: null };
    expect(fillPause({ ...closed, reopens: "open" })).toBe("Fills resume when the market opens.");
    expect(fillPause({ ...closed, reopens: "expires" })).toBe("Ends before the market opens. Cancel to free the deposit.");
    expect(fillPause({ ...closed, reopens: "calendar" })).toBe("Paused until skate9 sets the next holiday calendar.");
  });

  it("knows from the factory's calendar whether an order outlives the closure", () => {
    const sat = Date.UTC(2027, 0, 16, 1, 30) / 1000; // MLK weekend: closed Saturday 00:00 to Tuesday 02:00 UTC
    const mlk = { from: Date.UTC(2027, 0, 16) / 1000, until: Date.UTC(2027, 0, 19, 2) / 1000 };
    const cal = { closures: [mlk], calendarEnd: Date.UTC(2027, 11, 25, 2) / 1000 };
    expect(reopensFor(sat + 3 * 86_400, sat, cal)).toBe("expires"); // a 3-day order: Tuesday 01:30, before the open
    expect(reopensFor(sat + 4 * 86_400, sat, cal)).toBe("open");
    expect(reopensFor(sat + 4 * 86_400, sat, { ...cal, calendarEnd: mlk.until - 60 })).toBe("calendar");
  });
});
