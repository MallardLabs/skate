/*
 * The first-load intro's timeline: every number is ms from the first painted frame. Approved in
 * docs/prototypes/intro.html (keyframes in docs/assets/intro/); keep the two in step. The background's keyframe shapes
 * live in styles.css ("First-load intro"); their timings come from here (SpaceBackground passes them as CSS variables).
 */
export const T = {
  stars: {
    // Three depth tiers, faint first, bright last. Each star starts at base + spread × jitter (nudged by its distance
    // from the zenith, so the sky fills from the top centre outwards).
    far: { base: 0, spread: 220, dur: 420 },
    mid: { base: 40, spread: 240, dur: 440 },
    near: { base: 220, spread: 230, dur: 420, bloom: 860 },
  },
  field: { start: 0, dur: 1900 }, // parallax settle: far 1.02 / 8px, mid 1.035 / 14px, near 1.055 / 22px → rest
  overhead: { start: 120, dur: 1300 },
  planet: { start: 300, dur: 1500, y: 200 },
  atmo: { start: 380, dur: 1600, y: 280, fadeStart: 500, fadeDur: 1100 },
  rim: { start: 400, dur: 1100 },
  glow: { start: 640, dur: 1000 },
  flare: { start: 800, dur: 1200 },
  header: { start: 700, dur: 640, stagger: 50 }, // logo, nav, actions
  navPill: { start: 900, dur: 560, tabbar: 60 }, // the bottom tab bar's pill trails the header's by 60
  tabbar: { start: 760, dur: 700 },
  eyebrow: { start: 800, dur: 700 },
  line: { start: 880, dur: 720, stagger: 35 }, // Save, [reel], on a, [reel], [reel], long
  reels: { start: 900, stagger: 90, dur: [720, 780, 840] },
  card: { start: 980, dur: 900 },
  rows: { start: 1050, dur: 640, stagger: 40 }, // market, deposit, readout, ruler, button
  needle: { start: 1200, dur: 800 },
  meteor: { start: 2250, dur: 900, travel: { wide: 330, phone: 190 } },
  /** Every page but Trade: the page content fades in under the header instead of the trade choreography. */
  stage: { start: 800, dur: 700 },
} as const;

/** The page is at rest (the meteor excepted): `useIntroDone()` flips here. */
export const END = 2000;
/** Master clock length, covering the meteor. */
export const CLOCK = 3300;
/** Input fast-forwards whatever is left at this speed (so at most (END / FAST) ms). */
export const FAST = 5;

export type Bezier = readonly [number, number, number, number];

export const E = {
  glide: [0.33, 1, 0.68, 1], // planet + atmosphere: long, even deceleration
  expo: [0.16, 1, 0.3, 1], // card, field settle
  quint: [0.22, 1, 0.36, 1], // the app's EASE: text and chrome
  quart: [0.25, 1, 0.5, 1], // needle + number roll (AnimatedNumber's 1 − (1 − k)^4)
  star: [0.25, 0.6, 0.35, 1], // star fades: quick arrival, soft finish
  fade: [0.4, 0, 0.2, 1], // generic fades
  swell: [0.45, 0, 0.55, 1], // light: rim, glow, flare
  pop: [0.3, 1.45, 0.5, 1], // nav pill, bright stars (small overshoot)
  spin: [0.42, 0.05, 0.22, 1], // reel roll
  settle: [0.3, 0, 0.3, 1], // reel detent
  meteor: [0.3, 0.5, 0.45, 1],
} as const satisfies Record<string, Bezier>;

export const css = (e: Bezier) => `cubic-bezier(${e.join(", ")})`;

/** A cubic-bezier as a function (and its inverse), so JS-timed things land exactly where the CSS curves put them. */
export function bezier([x1, y1, x2, y2]: Bezier) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sx = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sy = (t: number) => ((ay * t + by) * t + cy) * t;
  const solve = (x: number) => {
    let lo = 0;
    let hi = 1;
    let t = x;
    for (let i = 0; i < 40; i++) {
      const v = sx(t);
      if (Math.abs(v - x) < 1e-7) break;
      if (v < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return t;
  };
  const at = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : sy(solve(x)));
  /** The progress (0–1) at which the curve reaches `y`. */
  const inverse = (y: number) => {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 40; i++) {
      const m = (lo + hi) / 2;
      if (at(m) < y) lo = m;
      else hi = m;
    }
    return (lo + hi) / 2;
  };
  return { at, inverse };
}

const quart = bezier(E.quart);
/** When the needle, sweeping 1× → its value, passes `p` (0–1) of the way: ticks and labels light up then. */
export const needleAt = (p: number) => T.needle.start + T.needle.dur * quart.inverse(Math.min(Math.max(p, 0), 0.985));

/** The rise used for text and chrome: up from `y` px while fading in. */
export const rise = (y: number): Keyframe[] => [
  { opacity: 0, transform: `translateY(${y}px)` },
  { opacity: 1, transform: "none" },
];
export const fadeIn: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }];
