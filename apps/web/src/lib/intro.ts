import { useSyncExternalStore } from "react";

/*
 * The first-load intro (stars, planet, then the UI) plays once per browser session. Decided here at module scope, before
 * the first render, so StrictMode's double renders and remounts all see the same answer:
 *   "full"    first load this session: the whole choreography (components/intro/engine.ts runs it);
 *   "reduced" first load with prefers-reduced-motion: one 200 ms fade of the whole page, nothing else;
 *   "none"    already seen this session (a reload in the same tab), or the browser can't animate: no intro at all.
 * `?intro` in the URL replays it regardless (for demos and review).
 */
export type IntroMode = "full" | "reduced" | "none";

const KEY = "skate9:intro";

function decide(): IntroMode {
  if (typeof window === "undefined" || typeof document === "undefined") return "none";
  if (typeof Element.prototype.animate !== "function" || typeof document.getAnimations !== "function") return "none";
  let replay = false;
  try {
    replay = new URLSearchParams(window.location.search).has("intro") || (import.meta.env.DEV && "__skateIntroHold" in window);
    if (!replay && sessionStorage.getItem(KEY)) return "none";
    sessionStorage.setItem(KEY, "1");
  } catch {
    if (!replay) return "none"; // storage blocked: don't risk replaying on every load
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduced" : "full";
}

export const introMode: IntroMode = decide();

// Background keyframes (styles.css) only run under html.intro; it's on before React's first paint.
if (introMode === "full") document.documentElement.classList.add("intro");

/** 0: playing, 1: at rest (done; the meteor may still be crossing), 2: over (nothing of the intro left on the page). */
let phase: 0 | 1 | 2 = introMode === "none" ? 2 : 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

export const introPhase = () => phase;

/** The page is at rest: the intro finished, was fast-forwarded to the end, or never ran. */
export function markIntroDone() {
  if (phase >= 1) return;
  phase = 1;
  emit();
}

/** Nothing of the intro remains (after the meteor): intro-only elements unmount and html.intro comes off. */
export function markIntroOver() {
  if (phase >= 2) return;
  phase = 2;
  document.documentElement.classList.remove("intro", "intro-ff");
  emit();
}

/** True once the intro has finished (or was skipped, or never ran this session). */
export function useIntroDone(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => phase >= 1,
    () => true,
  );
}

/** True once nothing of the intro is left (the shooting star has crossed too). */
export function useIntroOver(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => phase >= 2,
    () => true,
  );
}
