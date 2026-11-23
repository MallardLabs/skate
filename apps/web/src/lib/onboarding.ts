import { useSyncExternalStore } from "react";
import { referenceLeverage } from "./compare";
import { marketMeta, sortMarkets } from "./skate";

/*
 * The new-user tour: whether it's open, whether this browser has seen it, and the small amount of maths its copy
 * quotes. The tour itself lives in components/onboarding.
 */

/* ---------- Open state (one tour for the whole app) ---------- */

let open = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Opens the tour at step 1, whether or not it's been seen before (Docs' "Take the tour"). */
export const openOnboarding = () => {
  if (open) return;
  open = true;
  emit();
};

/** Closes the tour and remembers it, however it was closed (Skip, Escape, the scrim, or finishing). */
export const closeOnboarding = () => {
  markOnboarded();
  if (!open) return;
  open = false;
  emit();
};

export const useOnboardingOpen = () =>
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => open,
    () => false,
  );

/* ---------- Seen flag ---------- */

export const ONBOARDED_KEY = "skate9:onboarded";

export function hasOnboarded(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_KEY) !== null;
  } catch {
    return false;
  }
}

export function markOnboarded() {
  try {
    localStorage.setItem(ONBOARDED_KEY, "1");
  } catch {
    /* storage unavailable: the tour just won't remember */
  }
}

/* ---------- Numbers ---------- */

/** NVDA's LLTV (77%) as a WAD, for when there's no deployment to read one from. */
export const FALLBACK_LLTV_WAD = 770_000_000_000_000_000n;

/**
 * The leverage the tour quotes, from the market's reference leverage (3× where allowed, else the slider cap rounded
 * down): a whole number so the copy reads naturally ("At 2×"), at least 2×, and never above the reference itself.
 * `recommendedMax` is leverageLimits(lltv).recommendedMax.
 */
export function tourLeverage(recommendedMax: number): number {
  const ref = referenceLeverage(recommendedMax);
  const whole = Math.max(2, Math.floor(ref));
  return whole <= ref ? whole : ref;
}

/**
 * How far the price can fall before a fresh position at `lev` hits the market's LLTV: 1 − (L − 1) / (L × LLTV).
 * Clamped to 0–1 so a bad input can't produce a negative drop.
 */
export const liquidationDrop = (lev: number, lltv: number) =>
  lev <= 1 || lltv <= 0 ? 1 : Math.min(Math.max(1 - (lev - 1) / (lev * lltv), 0), 1);

/** The market the tour talks about: NVDA, else the first listed stock, else the first market. A curator's copy of a
 * market (same collateral, own LLTV) comes after the plain one. */
export function tourMarket<T extends { symbol: string; curator?: string | null }>(markets: readonly T[] | undefined): T | undefined {
  if (!markets?.length) return undefined;
  const sorted = sortMarkets([...markets]);
  sorted.sort((a, b) => Number(!!a.curator) - Number(!!b.curator));
  return sorted.find((m) => m.symbol === "NVDA") ?? sorted.find((m) => marketMeta(m.symbol).kind === "stock") ?? sorted[0];
}
