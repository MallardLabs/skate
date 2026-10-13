import { useEffect, useMemo } from "react";

const PREFIX = "skate9:seen:";
/** Older than this and a remembered value is more misleading than an empty slot. */
const MAX_AGE_MS = 7 * 86_400_000;

function read<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (!raw) return undefined;
    const { t, v } = JSON.parse(raw) as { t: number; v: T };
    return Date.now() - t < MAX_AGE_MS ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `live` once it has loaded (anything but undefined), else the value last seen under `key`. Lets numbers that need a
 * network round trip (the headline's savings and APYs) render with the page, then roll to fresh values when they land.
 * `remember: false` shows a live value without storing it, e.g. one computed around a failed request.
 */
export function useLastSeen<T>(key: string, live: T | undefined, remember = true): T | undefined {
  const seen = useMemo(() => read<T>(key), [key]);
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
