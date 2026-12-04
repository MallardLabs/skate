import { useRouterState } from "@tanstack/react-router";
import { Fragment, memo, useEffect, useLayoutEffect, useRef, type CSSProperties } from "react";
import { cn } from "../lib/cn";
import { useIntroOver } from "../lib/intro";
import { introBegin } from "./intro/engine";
import { Meteor } from "./intro/Meteor";
import { css, E, T, type Bezier } from "./intro/timeline";

/** The blade-and-planet mark's geometry, from docs/skate.pen ("Logo Mark"). Also drawn on canvas by lib/share.ts. */
export const MARK = {
  viewBox: [0, -4.2, 79.6, 50.2] as const,
  planet: { cx: 45.17, cy: 5.7, r: 9.86 },
  blade:
    "M74.86 1.2c0.66 1 0.44 2.8-0.28 4.46-6.56 12.8-37.26 29.54-57.12 30.1-7.82 0.12-9.02-3.1-8.76-4.96 0.2-1.66 1.6-3.72 2.84-5 0.72-0.76 0.06-1.6-0.68-1.2-5.18 3.18-10.86 8.66-10.86 13.9 0 5.34 6.54 7.46 13.44 7.46 27.88-0.2 66.08-22.54 66.08-39.96 0-3.8-1.96-6-3.9-6-0.88 0-1.06 0.68-0.76 1.2z",
};

export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox={MARK.viewBox.join(" ")} aria-hidden className={cn("h-[22px] w-auto fill-current", className)}>
      <circle {...MARK.planet} />
      <path d={MARK.blade} />
    </svg>
  );
}

/** "From the team behind Matchbox": shown in Docs and onboarding, not on every page. */
export function MatchboxCredit({ className }: { className?: string }) {
  return (
    <a
      href="https://matchbox.markets"
      target="_blank"
      rel="noreferrer noopener"
      className={cn("inline-flex items-center gap-2 text-xs font-medium text-ink-3 opacity-80 transition-opacity hover:opacity-100 light:opacity-100", className)}
    >
      From the team behind
      <img src="/matchbox.png" alt="Matchbox" width={97} height={14} className="h-3.5 w-auto light:invert" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export function Logo({ className, wordClassName }: { className?: string; wordClassName?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5 text-ink", className)}>
      <Mark />
      <span className={cn("display text-[21px] tracking-[-0.025em]", wordClassName)}>skate9</span>
    </span>
  );
}

/* ---------- Space background ---------- */

interface Star {
  x: number;
  y: number;
  r: number;
  o: number;
  big: boolean;
  twinkle?: { dur: number; delay: number };
}

/** Deterministic starfield (same seed as the mockups), laid out on a 1440×900 field that scales to cover. */
function makeStars(): Star[] {
  let s = 7;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
  const stars: Star[] = [];
  for (let i = 0; i < 170; i++) {
    const big = rnd() < 0.06;
    const r = big ? 1.3 : rnd() < 0.5 ? 0.5 : 0.8;
    const o = big ? 0.9 : 0.15 + rnd() * 0.55;
    const star: Star = { x: Math.round(rnd() * 1440), y: Math.round(rnd() * 900), r, o, big };
    // A handful twinkle; the rest stay still so the GPU has almost nothing to do.
    if (big || i % 11 === 0) star.twinkle = { dur: 3 + (i % 5), delay: (i % 7) * 0.6 };
    stars.push(star);
  }
  return stars;
}

/*
 * Three depth layers (faint, mid, bright) so the first-load intro can settle them at different parallax. Each star also
 * gets its intro delay, `--d`: its layer's base + spread × jitter, from a second seeded stream so the field itself is
 * unchanged, nudged by distance from the zenith so the sky fills from the top centre outwards.
 */
type Tier = "far" | "mid" | "near";
type SkyStar = Star & { d: CSSProperties };
const SKY = (() => {
  let s = 11;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
  const tiers: Record<Tier, SkyStar[]> = { far: [], mid: [], near: [] };
  for (const st of makeStars()) {
    const tier: Tier = st.big ? "near" : st.o >= 0.42 ? "mid" : "far";
    const zenith = Math.min(1, Math.hypot(st.x - 720, (st.y - 60) * 1.4) / 1000);
    const jitter = 0.65 * rnd() + 0.35 * zenith;
    const t = T.stars[tier];
    tiers[tier].push({ ...st, d: { "--d": `${Math.round(t.base + t.spread * jitter)}ms` } as CSSProperties });
  }
  return tiers;
})();
const TIERS = ["far", "mid", "near"] as const;

/* The intro's timings (components/intro/timeline.ts) for the keyframes in styles.css. Inert without html.intro. */
const timing = (dur: number, ease: Bezier | "linear", at: number) => `${dur}ms ${ease === "linear" ? ease : css(ease)} ${at}ms`;
const INTRO_VARS = {
  "--intro-overhead": timing(T.overhead.dur, E.fade, T.overhead.start),
  "--intro-field": timing(T.field.dur, E.expo, T.field.start),
  "--intro-planet": timing(T.planet.dur, E.glide, T.planet.start),
  "--intro-atmo": timing(T.atmo.dur, E.glide, T.atmo.start),
  "--intro-atmo-fade": timing(T.atmo.fadeDur, E.fade, T.atmo.fadeStart),
  "--intro-rim": timing(T.rim.dur, E.swell, T.rim.start),
  "--intro-glow": timing(T.glow.dur, E.swell, T.glow.start),
  "--intro-flare": timing(T.flare.dur, "linear", T.flare.start),
} as CSSProperties;
const TIER_VARS = {
  far: { "--intro-star": `${T.stars.far.dur}ms ${css(E.star)}` },
  mid: { "--intro-star": `${T.stars.mid.dur}ms ${css(E.star)}` },
  near: { "--intro-star": `${T.stars.near.dur}ms ${css(E.pop)}`, "--intro-bloom": `${T.stars.near.bloom}ms` },
} as Record<Tier, CSSProperties>;

const SINK = "translate(-50%, var(--sink, 0px))";
const PLANET = "absolute left-1/2 aspect-square w-[max(2400px,170vw)] rounded-full";

/**
 * Fixed behind everything: starfield, a faint glow overhead and a planet horizon along the bottom. On long pages the
 * planet sinks out of view as you scroll (a transform driven by a CSS variable, so React never re-renders). On the
 * first load of a session the sky assembles itself (html.intro; see components/intro/engine.ts).
 *
 * Light theme: the same layers in daylight, all from CSS tokens (styles.css), so switching re-renders nothing. The sky
 * turns pale, the stars become dark specks, the planet is a luminous sun with a warm rim, the atmosphere widens into its
 * bloom and a corona warms the bottom of the sky. The intro becomes a sunrise on the same tracks.
 */
export const SpaceBackground = memo(function SpaceBackground() {
  const root = useRef<HTMLDivElement>(null);
  const over = useIntroOver();
  const path = useRouterState({ select: (r) => r.location.pathname });
  const dense = path.startsWith("/portfolio") || path.startsWith("/activity");
  useLayoutEffect(() => introBegin(), []);
  useEffect(() => {
    let raf = 0;
    const on = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => root.current?.style.setProperty("--sink", `${Math.min(window.scrollY * 0.6, 260)}px`));
    };
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", on);
    };
  }, []);
  return (
    <div ref={root} aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden [background:var(--sky)] [contain:strict]" style={INTRO_VARS}>
      <div
        className="intro-overhead absolute top-[-620px] left-1/2 h-[900px] w-[900px] -translate-x-1/2 rounded-full"
        style={{ background: "radial-gradient(closest-side, var(--haze), transparent)" }}
      />
      {TIERS.map((tier) => (
        <svg
          key={tier}
          className={`intro-field intro-field-${tier} absolute inset-0 h-full w-full fill-star`}
          style={TIER_VARS[tier]}
          viewBox="0 0 1440 900"
          preserveAspectRatio="xMidYMid slice"
        >
          {tier === "near" && !over && (
            <defs>
              <radialGradient id="skate-bloom">
                <stop offset="0" stopColor="#fff" stopOpacity="0.75" />
                <stop offset="0.3" stopColor="#fff" stopOpacity="0.22" />
                <stop offset="1" stopColor="#fff" stopOpacity="0" />
              </radialGradient>
            </defs>
          )}
          {SKY[tier].map((st, i) =>
            st.twinkle ? (
              // The twinkle drives the circle's opacity, so the intro fades a wrapping group instead.
              <Fragment key={i}>
                {st.big && !over && <circle cx={st.x} cy={st.y} r={9} fill="url(#skate-bloom)" className="intro-bloom" style={st.d} />}
                <g className={cn("intro-star", st.big && "intro-star-big")} style={st.d}>
                  <circle
                    cx={st.x}
                    cy={st.y}
                    r={st.r}
                    className="star-twinkle"
                    style={{ "--tw-dur": `${st.twinkle.dur}s`, "--tw-delay": `${st.twinkle.delay}s`, opacity: st.o } as CSSProperties}
                  />
                </g>
              </Fragment>
            ) : (
              <circle key={i} cx={st.x} cy={st.y} r={st.r} fillOpacity={st.o} className="intro-star" style={st.d} />
            ),
          )}
        </svg>
      ))}
      {!over && <Meteor />}
      {/* Atmosphere (breathing inside a wrapper the intro raises), then the planet itself: black, so it hides the stars
          behind it, with its inner glow and lit rim as separate layers the intro lights in turn. In daylight the corona
          (light only) and the wider bloom ride with the atmosphere, and the planet is the sun. */}
      {/* Dense pages (Portfolio, Activity) keep only the stars (App v2): the planet sets below the edge. */}
      <div className={cn("absolute inset-0 transition-[opacity,transform] duration-700 ease-out", dense && "translate-y-[220px] opacity-0")}>
      <div className="intro-atmo absolute inset-0">
        <div className="sky-corona absolute left-1/2" style={{ transform: SINK }} />
        <div className="sky-atmo horizon-breathe absolute left-1/2 aspect-square rounded-full" style={{ transform: SINK }} />
      </div>
      <div className="intro-planet absolute inset-0">
        <div className={PLANET} style={{ top: "calc(100% - 130px)", transform: SINK, background: "var(--planet)" }} />
        <div className={cn(PLANET, "intro-glow")} style={{ top: "calc(100% - 130px)", transform: SINK, boxShadow: "var(--planet-glow)" }} />
        <div className={cn(PLANET, "intro-rim")} style={{ top: "calc(100% - 130px)", transform: SINK, boxShadow: "var(--planet-rim)" }} />
        {/* Intro only: a soft glint along the top of the arc as the rim catches the light. */}
        {!over && (
          <div
            className="intro-flare absolute top-[calc(100%-130px)] left-1/2 -mt-[55px] -ml-[550px] h-[110px] w-[1100px] opacity-0"
            style={{
              translate: "0 var(--sink, 0px)",
              background: "var(--flare)",
            }}
          />
        )}
      </div>
      </div>
    </div>
  );
});
