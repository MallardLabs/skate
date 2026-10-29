import { useEffect, useState } from "react";
import type { MarketKind } from "./skate";

/*
 * Robinhood's 24/5 stock session: Sunday 20:00 ET → Friday 20:00 ET. Mirrors the keeper's isUsEquity24x5Open, kept local
 * so the funding adapters in @skate/worker/client stay out of the main bundle. Exchange holidays come from the account
 * factory's closures (nextOpen).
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

/** When the next session opens (ms), or null while it's open. The session opens on an hour, so hourly steps find it. */
export function nextUsEquityOpen(nowMs: number): number | null {
  if (isUsEquityOpen(nowMs)) return null;
  let t = Math.ceil(nowMs / HOUR) * HOUR;
  for (let i = 0; i < 24 * 4; i++, t += HOUR) if (isUsEquityOpen(t)) return t;
  return null;
}

/** A holiday closure the account factory holds (its `closures()`, v9 and later), in unix seconds: closed from `from` to `until`. */
export interface Closure {
  from: number;
  until: number;
}

/**
 * When the stock market next opens (ms), or null while it's open: the 24/5 session, with the factory's holiday closures
 * on top. A closure that ends in a weekend opens with the session after it.
 */
export function nextOpen(nowMs: number, closures: readonly Closure[] = []): number | null {
  let t = nowMs;
  for (let i = 0; i < 2 * closures.length + 2; i++) {
    const c = closures.find((x) => x.from * 1000 <= t && t < x.until * 1000);
    const next = c ? c.until * 1000 : nextUsEquityOpen(t);
    if (next === null) break;
    t = next;
  }
  return t === nowMs ? null : t;
}

/** When the session last closed (ms), or null while it's open. It closes on an hour, so hourly steps find it. */
export function lastUsEquityClose(nowMs: number): number | null {
  if (isUsEquityOpen(nowMs)) return null;
  let t = Math.floor(nowMs / HOUR) * HOUR;
  for (let i = 0; i < 24 * 4; i++, t -= HOUR) if (isUsEquityOpen(t - HOUR)) return t;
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

/** Wall clock that ticks every `everyMs`. */
export function useNow(everyMs = 30_000): number {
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
 * Why chunk fills wait right now, or null: a session market (v9 guards it with exchange hours) while the session is
 * closed, which the factory refuses fills in, or the sequencer behind or just back, which the keeper waits out.
 */
export function fillPause(p: { session: boolean; sessionClosed: boolean | null; sequencer: SequencerState | null }): string | null {
  if (p.session && p.sessionClosed) return "Fills resume when the market opens.";
  if (p.sequencer?.down) return "Fills resume when the chain catches up.";
  if (p.sequencer && !p.sequencer.fill) return "Fills resume within the hour.";
  return null;
}

/** Why a session market offers no chunks once the factory's holiday calendar has run out. */
export const CHUNKS_PAUSED = "Chunk orders here are paused until skate9 sets the next holiday calendar.";

/**
 * The factory's holiday calendar end as the app knows it: unix seconds (0 when none is set), null while it hasn't been
 * read yet, or "none" for a factory without one (before v10), whose fills never stop at a calendar's end.
 */
export type CalendarEnd = bigint | null | "none";

/**
 * Whether a session (stock) market's chunk orders can't fill: the factory's holiday calendar has run out, and from
 * then no keeper fill lands there. v10's checkOrder still places the order, so its first chunk would fill and the rest
 * never would (HE-3); v11 refuses it with SessionClosed. Either way the app offers one trade only.
 */
export function calendarRanOut(p: { session: boolean; calendarEnd: CalendarEnd; now: number }): boolean {
  return p.session && typeof p.calendarEnd === "bigint" && BigInt(Math.floor(p.now)) >= p.calendarEnd;
}

/**
 * Why a market offers no chunk orders right now: its calendar has run out (calendarRanOut, which the form explains),
 * or, on a session market, the calendar hasn't been read yet. Until it has, the app can't tell, and on v10 an order
 * placed past the calendar fills only its first chunk, so chunks wait for the read (2026-10-29 N-5). Null: offered.
 */
export function chunksHeld(p: { session: boolean; calendarEnd: CalendarEnd; now: number }): "calendar" | "unread" | null {
  if (calendarRanOut(p)) return "calendar";
  return p.session && p.calendarEnd === null ? "unread" : null;
}

/** A word for opens while the sequencer is behind or just back: no on-chain feed tells the account, so the app does. */
export function chainLag(s: SequencerState | null): string | null {
  if (!s || s.fill) return null;
  return s.down ? "Chain is behind. Prices may lag." : "Chain just caught up. Prices may lag.";
}

/** Countdown text to the next stock session, or null while it's open (`closures`: the factory's holidays). */
export function useMarketOpensIn(kind: MarketKind, closures: readonly Closure[] = []): string | null {
  const now = useNow();
  if (kind !== "stock") return null;
  const next = nextOpen(now, closures);
  return next === null ? null : fmtCountdown(next - now);
}
