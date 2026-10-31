import { nextSessionOpen, type Closure, type SessionCalendar } from "@skate/sdk";
import { useEffect, useState } from "react";
import type { MarketKind } from "./skate";

export type { Closure } from "@skate/sdk";

/*
 * Robinhood's 24/5 stock session: Sunday 20:00 ET → Friday 20:00 ET. Mirrors the keeper's isUsEquity24x5Open, kept local
 * so the funding adapters in @skate/worker/client stay out of the main bundle. Exchange holidays come from the account
 * factory's closures. Whether the market is open is this session (nextOpen); when chunk fills resume is the factory's
 * own UTC window instead (nextFillsOpen), which opens up to two hours later.
 */
const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" });
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function isUsEquityOpen(nowMs: number): boolean {
  const parts = ET.formatToParts(new Date(nowMs));
  const day = WEEKDAYS.indexOf(parts.find((p) => p.type === "weekday")?.value ?? "");
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  if (day === 6) return false;
  if (day === 0) return hour >= 20;
  if (day === 5) return hour < 20;
  return day >= 1 && day <= 4;
}

const HOUR = 3_600_000;

/** When the 24/5 session next opens (ms), or null while it's open. It opens on an hour, so hourly steps find it. */
function nextSessionHour(nowMs: number): number | null {
  if (isUsEquityOpen(nowMs)) return null;
  let t = Math.ceil(nowMs / HOUR) * HOUR;
  for (let i = 0; i < 24 * 4; i++, t += HOUR) if (isUsEquityOpen(t)) return t;
  return null;
}

/**
 * When the stock market next opens (ms), or null while it's open: the 24/5 session in New York, with the factory's
 * holiday closures on top. A closure that ends in a weekend opens with the session after it. This is what "Market
 * closed" means; fills wait for the factory's own window (nextFillsOpen, 2026-10-29 final N-13).
 */
export function nextOpen(nowMs: number, closures: readonly Closure[] = []): number | null {
  let t = nowMs;
  for (let i = 0; i < 2 * closures.length + 2; i++) {
    const c = closures.find((x) => x.from * 1000 <= t && t < x.until * 1000);
    const next = c ? c.until * 1000 : nextSessionHour(t);
    if (next === null) break;
    t = next;
  }
  return t === nowMs ? null : t;
}

/**
 * When the account factory lets a stock market's chunk fills land again (ms), or null while it does: its UTC window
 * (closed Saturday 00:00 to Monday 02:00 UTC) with its holiday closures on top. That's up to two hours after New York's
 * Sunday 20:00, and in winter it closes an hour before New York's Friday 20:00 (2026-10-29 final D-17).
 */
export function nextFillsOpen(nowMs: number, closures: readonly Closure[] = []): number | null {
  const nowS = Math.floor(nowMs / 1000);
  const open = nextSessionOpen(nowS, { closures, calendarEnd: null });
  return open === null || open <= nowS ? null : open * 1000;
}

/** "1h 12m" until the factory lets fills land again (nextFillsOpen), or null while it does. */
export function fillsResumeIn(nowMs: number, closures: readonly Closure[] = []): string | null {
  const at = nextFillsOpen(nowMs, closures);
  return at === null ? null : fmtCountdown(at - nowMs);
}

/** Where the 24/5 session closed for the closed moment `ms`. It closes on an hour, so hourly steps find it. */
function weeklyClose(ms: number): number | null {
  let t = Math.floor(ms / HOUR) * HOUR;
  for (let i = 0; i < 24 * 4; i++, t -= HOUR) if (isUsEquityOpen(t - HOUR)) return t;
  return null;
}

/**
 * When the stock market last closed (ms), or null while it's open: the 24/5 session's close, or the start of the
 * factory's holiday closures that keep it shut, whichever began the stretch it's closed in now (2026-10-29 final D-18).
 */
export function lastUsEquityClose(nowMs: number, closures: readonly Closure[] = []): number | null {
  const shutBy = (ms: number) => closures.filter((c) => c.from * 1000 <= ms && ms < c.until * 1000);
  const open = (ms: number) => isUsEquityOpen(ms) && shutBy(ms).length === 0;
  if (open(nowMs)) return null;
  // Walk back to where the closed stretch began. Each step goes to the start of the closure or weekend that shuts the
  // moment just before `t`, so overlapping closures and a holiday joined to a weekend are crossed one at a time.
  let t = nowMs;
  for (let i = 0; i < 2 * closures.length + 4; i++) {
    const before = t - 1;
    if (open(before)) return t;
    const shut = shutBy(before);
    const start = shut.length > 0 ? Math.min(...shut.map((c) => c.from * 1000)) : weeklyClose(before);
    if (start === null) return null;
    t = start;
  }
  return null;
}

/** "3h 12m", "45m", "1d 4h". */
export function fmtCountdown(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Wall clock in ms, ticking every `everyMs` (orders.ts' useNowS is the seconds one, for countdowns). */
export function useNowMs(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

/**
 * The keeper's view of the sequencer (its /v1/keeper/status `sequencer`): `down` while the chain's newest block lags
 * wall time, and `fill` false from then until it has been back an hour, so prices and pools can catch up first.
 */
export interface SequencerState {
  fill: boolean;
  down: boolean;
}

/** The sequencer state from a keeper status body, or null when the keeper doesn't report one. */
export function readSequencer(body: unknown): SequencerState | null {
  const s = (body as { sequencer?: { fill?: unknown; down?: unknown } } | null)?.sequencer;
  if (!s || typeof s.fill !== "boolean" || typeof s.down !== "boolean") return null;
  return { fill: s.fill, down: s.down };
}

/**
 * Whether a live order on a closed session market fills again: the factory reopens before its deadline ("open"), it
 * expires first ("expires"), or the factory's calendar runs out before any reopen ("calendar"). Orders the app placed
 * before the 2026-10-29 final F-05 fix lived 3 days, shorter than a long weekend.
 */
export type Reopens = "open" | "expires" | "calendar";

export function reopensFor(deadline: number, nowS: number, calendar: SessionCalendar): Reopens {
  const open = nextSessionOpen(nowS, calendar);
  if (open === null) return "calendar";
  return open < deadline ? "open" : "expires";
}

/**
 * Why chunk fills wait right now, or null: a session market (v9 guards it with exchange hours) while the session is
 * closed, which the factory refuses fills in, or the sequencer behind or just back, which the keeper waits out. For a
 * live order, `reopens` says whether its fills resume at all (they do when it's left out). `resumesIn`: how long until
 * the factory's window opens (fillsResumeIn), once its calendar is read: up to two hours after the market itself.
 */
export function fillPause(p: {
  session: boolean;
  sessionClosed: boolean | null;
  sequencer: SequencerState | null;
  reopens?: Reopens;
  resumesIn?: string | null;
}): string | null {
  if (p.session && p.sessionClosed) {
    if (p.reopens === "expires") return "Ends before the market opens. Cancel to free the deposit.";
    if (p.reopens === "calendar") return "Paused until skate9 sets the next holiday calendar.";
    return p.resumesIn ? `Fills resume in ${p.resumesIn}.` : "Fills resume when the market opens.";
  }
  if (p.sequencer?.down) return "Fills resume when the chain catches up.";
  if (p.sequencer && !p.sequencer.fill) return "Fills resume within the hour.";
  return null;
}

/** Why a session market offers no chunks once the factory's holiday calendar has run out. */
export const CHUNKS_PAUSED = "Chunk orders here are paused until skate9 sets the next holiday calendar.";

/**
 * The factory's holiday calendar end as the app knows it: unix seconds (0 when none is set), null while it hasn't been
 * read yet, "failed" when the read failed, or "none" for a factory without one (before v10), whose fills never stop at
 * a calendar's end.
 */
export type CalendarEnd = bigint | null | "failed" | "none";

/**
 * Whether a session (stock) market's chunk orders can't fill: the factory's holiday calendar has run out, and from
 * then no keeper fill lands there. v10's checkOrder still places the order, so its first chunk would fill and the rest
 * never would (HE-3); v11 refuses it with SessionClosed. Either way the app offers one trade only. `nowS`: unix seconds.
 */
export function calendarRanOut(p: { session: boolean; calendarEnd: CalendarEnd; nowS: number }): boolean {
  return p.session && typeof p.calendarEnd === "bigint" && BigInt(Math.floor(p.nowS)) >= p.calendarEnd;
}

/** Why a market offers no chunk orders right now (chunksHeld). */
export type ChunksHold = "calendar" | "unread" | "failed" | "guard";

/**
 * Why a market offers no chunk orders right now: its calendar has run out (calendarRanOut, which the form explains);
 * on a session market, the calendar hasn't been read yet ("unread": until it has, the app can't tell, and on v10 an
 * order placed past the calendar fills only its first chunk, 2026-10-29 N-5) or its read failed ("failed": the form
 * says it couldn't check, not that the calendar ran out); or the market's guard couldn't be read ("guard"), so whether
 * it keeps exchange hours at all is unknown (2026-10-29 final F-06). Null: offered.
 */
export function chunksHeld(p: { session: boolean; guardUnknown?: boolean; calendarEnd: CalendarEnd; nowS: number }): ChunksHold | null {
  if (p.guardUnknown) return "guard";
  if (calendarRanOut(p)) return "calendar";
  if (!p.session) return null;
  return p.calendarEnd === null ? "unread" : p.calendarEnd === "failed" ? "failed" : null;
}

/** A word for opens while the sequencer is behind or just back: no on-chain feed tells the account, so the app does. */
export function chainLag(s: SequencerState | null): string | null {
  if (!s || s.fill) return null;
  return s.down ? "Chain is behind. Prices may lag." : "Chain just caught up. Prices may lag.";
}

/** Countdown text to the next stock session in New York (nextOpen), or null while it's open (`closures`: the factory's holidays). */
export function useMarketOpensIn(kind: MarketKind, closures: readonly Closure[] = []): string | null {
  const nowMs = useNowMs();
  if (kind !== "stock") return null;
  const next = nextOpen(nowMs, closures);
  return next === null ? null : fmtCountdown(next - nowMs);
}
