import type { PublicClient } from "viem";
import { accountFactoryAbi } from "./abis";
import type { SkateDeployment } from "./deployments";

/**
 * The stock session as the account factory gates keeper fills on a session market (SkateAccountFactory.sessionClosed,
 * v9 on): closed every Saturday 00:00 to Monday 02:00 UTC, in each holiday closure the owner has scheduled, and, from
 * v10, from the moment its closure calendar runs out (calendarEnd). That window is what decides when a chunk order can
 * fill, not the exchange's own hours in New York time: the factory's closes a little early and opens up to two hours
 * late, so prices and pools have caught up first. All times are unix seconds.
 */

/** A holiday closure the account factory holds (its `closures()`, v9 and later): closed from `from` until `until`. */
export interface Closure {
  from: number;
  until: number;
}

/**
 * A factory's session calendar: its closures and where they run out (`calendarEnd`, v10 on: 0 when none is set, which
 * closes every session market's fills; null for a factory without one, whose fills never stop at a calendar's end).
 */
export interface SessionCalendar {
  closures: readonly Closure[];
  calendarEnd: number | null;
}

const DAY = 86_400;
const HOUR = 3_600;
/** The weekly close, Saturday 00:00 UTC, and the open, Monday 02:00 UTC, in seconds since Monday 00:00 UTC. */
const WEEK_CLOSES = 5 * DAY;
const WEEK_OPENS = 2 * HOUR;
const WEEK = 7 * DAY;
/** Seconds since Monday 00:00 UTC (1 January 1970 was a Thursday), as the factory counts them. */
const intoWeek = (t: number) => (((t + 3 * DAY) % WEEK) + WEEK) % WEEK;

/** Whether the factory refuses keeper fills on a session market at `t`: the weekend, a closure, or past the calendar. */
export function sessionClosedAt(t: number, cal: SessionCalendar): boolean {
  if (cal.calendarEnd !== null && t >= cal.calendarEnd) return true;
  const w = intoWeek(t);
  if (w >= WEEK_CLOSES || w < WEEK_OPENS) return true;
  return cal.closures.some((c) => c.from <= t && t < c.until);
}

/**
 * The first second at or after `t` that the factory lets keeper fills land on a session market, walking through the
 * weekend and any closures that chain onto it; null when the calendar runs out first.
 */
export function nextSessionOpen(t: number, cal: SessionCalendar): number | null {
  // Each step moves to the end of a closed window that covers `t`; windows are at most a few days, so this ends.
  for (let i = 0; i < 4 * cal.closures.length + 16; i++) {
    if (cal.calendarEnd !== null && t >= cal.calendarEnd) return null;
    const w = intoWeek(t);
    if (w >= WEEK_CLOSES) t += WEEK - w + WEEK_OPENS;
    else if (w < WEEK_OPENS) t += WEEK_OPENS - w;
    else {
      const c = cal.closures.find((x) => x.from <= t && t < x.until);
      if (!c) return t;
      t = c.until;
    }
  }
  return null;
}

/** When the session at `t` (open) next closes: the weekend, the next closure, or the calendar's end. */
function nextSessionClose(t: number, cal: SessionCalendar): number {
  let close = t + (WEEK_CLOSES - intoWeek(t));
  for (const c of cal.closures) if (c.from > t && c.from < close) close = c.from;
  if (cal.calendarEnd !== null && cal.calendarEnd < close) close = cal.calendarEnd;
  return close;
}

/**
 * The moment `seconds` of open session have passed since `start`, counting only the time the factory lets keeper
 * fills land; null when that isn't before `limit`.
 */
export function sessionTimeReached(start: number, seconds: number, cal: SessionCalendar, limit: number): number | null {
  let t = start;
  let left = seconds;
  for (let i = 0; i < 1_000; i++) {
    const open = nextSessionOpen(t, cal);
    if (open === null || open >= limit) return null;
    const close = Math.min(nextSessionClose(open, cal), limit);
    if (close - open >= left) return open + left;
    left -= close - open;
    t = close;
  }
  return null;
}

/**
 * The current factory's session calendar: its closures (v9 on) and calendarEnd (v10 on; null before). Throws when a
 * read fails: until it has been read, a session market's chunk orders hold (planChunks).
 */
export async function readSessionCalendar(client: PublicClient, d: Pick<SkateDeployment, "accounts">): Promise<SessionCalendar> {
  if (!d.accounts || d.accounts.version < 9) return { closures: [], calendarEnd: null };
  const factory = d.accounts.factory;
  const [closures, calendarEnd] = await Promise.all([
    client.readContract({ address: factory, abi: accountFactoryAbi, functionName: "closures" }),
    d.accounts.version >= 10 ? client.readContract({ address: factory, abi: accountFactoryAbi, functionName: "calendarEnd" }) : Promise.resolve(null),
  ]);
  return {
    closures: closures.map((c) => ({ from: Number(c.from), until: Number(c.until) })),
    calendarEnd: calendarEnd === null ? null : Number(calendarEnd),
  };
}
