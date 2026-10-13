import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

/*
 * Appearance. "system" follows the OS (prefers-color-scheme), "light" and "dark" pin it; the choice is kept in
 * localStorage (skate9:theme). index.html applies it before the first paint (same key, same rules), so a load never
 * flashes the wrong theme. The colours are CSS variables keyed on html[data-theme] (styles.css), so a switch re-renders
 * next to nothing: it crossfades the page with a view transition where there is one, and snaps under reduced motion.
 */
export type ThemePref = "system" | "light" | "dark";
export type Theme = "light" | "dark";

const KEY = "skate9:theme";
/** The browser chrome's colour (`--void`). */
const CHROME: Record<Theme, string> = { dark: "#000000", light: "#f5f4f1" };

const os = window.matchMedia("(prefers-color-scheme: light)");

function stored(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

const resolve = (pref: ThemePref): Theme => (pref === "system" ? (os.matches ? "light" : "dark") : pref);

let state: { pref: ThemePref; theme: Theme } = (() => {
  const pref = stored();
  return { pref, theme: resolve(pref) };
})();

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

function paint(theme: Theme) {
  const html = document.documentElement;
  html.dataset.theme = theme;
  html.style.colorScheme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", CHROME[theme]);
}

function commit(pref: ThemePref) {
  const theme = resolve(pref);
  const changed = theme !== state.theme;
  state = { pref, theme };
  if (!changed) return emit();
  const html = document.documentElement;
  // Nothing else animates while the theme changes: hover fades and the like would trail the crossfade.
  html.classList.add("theming");
  const swap = () => {
    paint(theme);
    flushSync(emit);
  };
  const still = () => requestAnimationFrame(() => requestAnimationFrame(() => html.classList.remove("theming")));
  const motion = !window.matchMedia("(prefers-reduced-motion: reduce)").matches && document.visibilityState === "visible";
  if (motion && typeof document.startViewTransition === "function") {
    document.startViewTransition(swap).finished.finally(still);
  } else {
    swap();
    still();
  }
}

paint(state.theme); // index.html already did; this keeps the two in step if they ever disagree

os.addEventListener("change", () => state.pref === "system" && commit("system"));
// Another tab changed it.
window.addEventListener("storage", (e) => e.key === KEY && commit(stored()));

export function setTheme(pref: ThemePref) {
  try {
    localStorage.setItem(KEY, pref);
  } catch {
    // storage blocked: it still applies to this page
  }
  if (pref !== state.pref) commit(pref);
}

/** The saved preference and the theme it resolves to right now. */
export function useTheme() {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}
