import { useEffect, useMemo } from "react";

const PREFIX = "skate9:seen:";
/** Older than this and a remembered value is more misleading than an empty slot. */
const MAX_AGE_MS = 7 * 86_400_000;

/** A finite number: the shape of a remembered APY. */
export const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/**
 * The value remembered under `key`, if it's recent and, with `valid`, of the shape the caller renders. Anything on this
 * origin can write localStorage: a bad entry is dropped, never handed to the page to throw on (2026-10-29 final F-08).
 */
function read<T>(key: string, valid?: (v: unknown) => v is T): T | undefined {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (!raw) return undefined;
    const e = parseJson(raw) as { t?: unknown; v?: unknown } | null | undefined;
    const fresh = typeof e === "object" && e !== null && isFiniteNumber(e.t) && Date.now() - e.t < MAX_AGE_MS && "v" in e;
    if (fresh && (!valid || valid(e.v))) return e.v as T;
    localStorage.removeItem(PREFIX + key);
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * `live` once it has loaded (anything but undefined), else the value last seen under `key`. Lets numbers that need a
 * network round trip (the headline's savings and APYs) render with the page, then roll to fresh values when they land.
 * `remember: false` shows a live value without storing it, e.g. one computed around a failed request. `valid` checks a
 * remembered value's shape (isFiniteNumber, Hero's isHeroItems): pass it whenever the value is rendered.
 */
export function useLastSeen<T>(key: string, live: T | undefined, remember = true, valid?: (v: unknown) => v is T): T | undefined {
  // `valid` is a fixed module function at every call site, so the key alone decides when to read again.
  const seen = useMemo(() => read<T>(key, valid), [key]);
  useEffect(() => {
    if (live === undefined || !remember) return;
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify({ t: Date.now(), v: live }));
    } catch {
      // Storage full or blocked: the live value still shows.
    }
  }, [key, live, remember]);
  return live !== undefined ? live : seen;
}
