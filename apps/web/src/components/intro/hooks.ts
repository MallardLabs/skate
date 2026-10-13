import { createContext, useContext, useLayoutEffect, useState } from "react";
import { claimStage, introRunning } from "./engine";

/**
 * Whether this component joins the intro: decided once, on mount. "chrome" (header, tab bar) joins whenever the intro
 * is playing; "stage" (the trade hero and widget) also has to win the stage from the page fade (see claimStage).
 */
export function useIntroMount(kind: "chrome" | "stage" = "chrome"): boolean {
  const [on] = useState(() => (kind === "stage" ? claimStage() : introRunning()));
  return on;
}

/**
 * Starts this component's intro animations on mount, before its first paint, when `on`; cancels them on unmount. `build`
 * reads refs and returns the animations (introAnimate's nulls are fine).
 */
export function useIntroEffect(on: boolean, build: () => (Animation | null | undefined)[]) {
  useLayoutEffect(() => {
    if (!on) return;
    const anims = build().filter((a): a is Animation => !!a);
    return () => anims.forEach((a) => a.cancel());
  }, [on]); // mount only: `on` never changes for a mounted component
}

/** The trade widget's claim, for the form inside it (rows, readout, ruler). */
export const IntroStage = createContext(false);
/** Inside the trade widget: does this mount join the intro? */
export const useIntroStage = () => {
  const stage = useContext(IntroStage);
  const [on] = useState(() => stage && introRunning());
  return on;
};
