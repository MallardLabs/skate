import { useEffect, useState } from "react";
import type { MarketKind } from "./skate";

/*
 * Robinhood's 24/5 stock session: Sunday 20:00 ET → Friday 20:00 ET (exchange holidays not modelled). Mirrors the
 * keeper's isUsEquity24x5Open, kept local so the funding adapters in @skate/worker/client stay out of the main bundle.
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

/** Countdown text to the next stock session, or null while it's open. */
export function useMarketOpensIn(kind: MarketKind): string | null {
  const now = useNow();
  if (kind !== "stock") return null;
  const next = nextUsEquityOpen(now);
  return next === null ? null : fmtCountdown(next - now);
}
