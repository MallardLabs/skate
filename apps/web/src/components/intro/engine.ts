import { introMode, introPhase, markIntroDone, markIntroOver } from "../../lib/intro";
import { CLOCK, css, E, END, FAST, fadeIn, T, type Bezier } from "./timeline";

/*
 * Plays the intro on one shared clock. Everything is the Web Animations API (transform and opacity only), so it runs on
 * the compositor and one place can retime all of it:
 *   - the background is CSS keyframes under html.intro (styles.css), the foreground is element.animate() from here;
 *   - t = 0 is the first painted frame; every animation is pinned to it (startTime), so pieces that mount later (the
 *     trade route's chunk, the headline once its data lands) stay on the same timeline;
 *   - any pointer, key, wheel or touch before END fast-forwards the rest at FAST× (at most END / FAST ms) and drops the
 *     shooting star;
 *   - useIntroDone() flips at END once every foreground animation has finished; the intro is "over" after the meteor.
 */

type Running = { start: number | null; rate: number; held: number | null; fast: boolean };
const clock: Running = { start: null, rate: 1, held: null, fast: false };

/** Foreground animations started here: the intro is done once they have all landed. */
const fg = new Set<Animation>();
/** Background ones started here (the meteor): on the clock, but nothing waits for them. */
const bg = new Set<Animation>();
/** The END and CLOCK timers: target-less animations, so they speed up with everything else. */
const timers = new Set<Animation>();

const timelineNow = () => {
  const t = document.timeline.currentTime;
  return typeof t === "number" ? t : performance.now();
};

const isIntroCss = (a: Animation) => typeof CSSAnimation !== "undefined" && a instanceof CSSAnimation && a.animationName.startsWith("intro-");

function everything(): Animation[] {
  return [...fg, ...bg, ...timers, ...document.getAnimations().filter(isIntroCss)];
}

/** Puts an animation on the intro clock: same t = 0, same speed (or held, in screenshot mode). */
function pin(a: Animation) {
  if (clock.held !== null) {
    a.pause();
    a.currentTime = clock.held;
    return;
  }
  if (clock.start === null) return; // before the first frame: it starts with that frame, like the CSS ones
  a.playbackRate = clock.rate;
  a.startTime = clock.start;
}

/** Intro time in ms (it runs FAST× after a fast-forward). For JS-driven pieces, e.g. the leverage readout's roll. */
export function introNow(): number {
  if (clock.held !== null) return clock.held;
  if (clock.start === null) return 0;
  return Math.max(0, (performance.now() - clock.start) * clock.rate);
}

/** Whether the intro is still playing (so a component mounting now should join in). */
export const introRunning = () => introMode === "full" && introPhase() === 0;

export interface IntroTiming {
  /** Start, in intro ms. */
  at: number;
  dur: number;
  /** Easing over the whole animation (like the prototype's), not per keyframe as in CSS. Default: quint. */
  ease?: Bezier | "linear";
  /** Background coda (the meteor): plays on the clock, but the intro doesn't wait for it to be done. */
  coda?: boolean;
}

/** element.animate() on the intro clock. Rests on the element's own style, so keyframes end where the page rests. */
export function introAnimate(el: Element | null | undefined, keyframes: Keyframe[], { at, dur, ease = E.quint, coda }: IntroTiming) {
  if (!el || !introRunning()) return null;
  const a = el.animate(keyframes, { delay: at, duration: dur, easing: ease === "linear" ? "linear" : css(ease), fill: "backwards" });
  pin(a);
  const set = coda ? bg : fg;
  set.add(a);
  const drop = () => set.delete(a);
  a.finished.then(drop, drop);
  return a;
}

/* ---------- Start, settle, finish ---------- */

let begun = false;

function timer(duration: number, then: () => void) {
  const a = new Animation(new KeyframeEffect(null, null, { duration }), document.timeline);
  a.play();
  timers.add(a);
  pin(a);
  a.finished.then(
    () => {
      timers.delete(a);
      then();
    },
    () => timers.delete(a),
  );
  return a;
}

let overTimer: Animation | null = null;

async function settle() {
  // Pieces that mounted late (the headline waits for data) may still be landing: let them.
  for (let i = 0; i < 4; i++) {
    const live = [...fg].filter((a) => a.playState === "running");
    if (!live.length) break;
    await Promise.allSettled(live.map((a) => a.finished));
  }
  stopListening();
  markIntroDone();
  if (clock.fast) markIntroOver();
}

/** Called on the first commit (SpaceBackground). t = 0 is the next frame: the first one the intro is painted in. */
export function introBegin() {
  if (begun || !introRunning()) return;
  begun = true;
  if (import.meta.env.DEV && "__skateIntroHold" in window) clock.held = 0;
  timer(END, () => void settle());
  overTimer = timer(CLOCK, markIntroOver);
  requestAnimationFrame((ts) => {
    if (clock.start === null) clock.start = ts;
    for (const a of everything()) pin(a);
  });
}

/* ---------- Fast-forward ---------- */

function fastForward() {
  if (clock.fast || !introRunning() || introNow() >= END) return;
  clock.fast = true;
  document.documentElement.classList.add("intro-ff"); // the shooting star is skipped (styles.css)
  overTimer?.cancel();
  if (clock.start !== null && clock.held === null) {
    const t = timelineNow();
    const elapsed = (t - clock.start) * clock.rate;
    clock.rate = FAST;
    clock.start = t - elapsed / FAST;
  } else clock.rate = FAST;
  for (const a of everything()) pin(a);
}

const INPUTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
function stopListening() {
  for (const ev of INPUTS) window.removeEventListener(ev, fastForward, { capture: true });
}
if (introMode === "full") for (const ev of INPUTS) window.addEventListener(ev, fastForward, { passive: true, capture: true });

/* ---------- The page shell ---------- */

/** prefers-reduced-motion: a single 200 ms fade of the whole page. Returns a cleanup. */
export function introFadeShell(el: HTMLElement | null) {
  if (!el || introMode !== "reduced" || introPhase() !== 0) return;
  const a = el.animate(fadeIn, { duration: 200, easing: css(E.fade), fill: "backwards" });
  a.finished.then(
    () => {
      markIntroDone();
      markIntroOver();
    },
    () => {},
  );
  return () => a.cancel();
}

/*
 * The stage: what's under the header. The trade page choreographs its own (claimStage); every other page fades in as a
 * whole. The trade route is code-split and can mount after the shell, so whoever comes second decides: a claim made
 * before the fade has visibly started cancels it.
 */
let stage: "open" | "claimed" | "faded" = "open";
let stageAnim: Animation | null = null;

/** Trade page: take the stage for the hero and widget choreography. False when it's too late (the page fade won). */
export function claimStage(): boolean {
  if (!introRunning()) return false;
  if (stage === "claimed") return true;
  if (stage === "faded") {
    if (introNow() >= T.stage.start - 16) return false;
    stageAnim?.cancel();
    stageAnim = null;
  }
  stage = "claimed";
  return true;
}

/** Every other page: fade `main` in. Returns a cleanup. */
export function introFadeStage(el: HTMLElement | null) {
  if (stage === "claimed") return;
  const a = introAnimate(el, fadeIn, { at: T.stage.start, dur: T.stage.dur, ease: E.fade });
  if (!a) return;
  stage = "faded";
  stageAnim = a;
  return () => {
    a.cancel();
    if (stageAnim === a) {
      stageAnim = null;
      stage = "open";
    }
  };
}

/* ---------- Dev: hold and seek, for screenshots (e2e/intro harness) ---------- */

if (import.meta.env.DEV && introMode === "full") {
  Object.assign(window, {
    __skateIntro: {
      /** Freeze everything at `ms` of the intro. */
      seek(ms: number) {
        clock.held = ms;
        for (const a of everything()) pin(a);
      },
      fastForward,
      get state() {
        return { phase: introPhase(), now: introNow(), fast: clock.fast, running: fg.size };
      },
    },
  });
}
