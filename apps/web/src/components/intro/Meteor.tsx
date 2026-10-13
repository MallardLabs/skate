import { useLayoutEffect, useRef } from "react";
import { introAnimate } from "./engine";
import { E, T } from "./timeline";

/**
 * Intro only: one shooting star across the top of the sky, after everything has landed. Head at the origin, tail
 * trailing behind along the travel axis. On phones it skims the band between the header and the headline. Skipped on
 * fast-forward (html.intro-ff hides it).
 */
export function Meteor() {
  const tail = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const d = window.matchMedia("(max-width: 639px)").matches ? T.meteor.travel.phone : T.meteor.travel.wide;
    const a = introAnimate(
      tail.current,
      [
        { opacity: 0, transform: "translateX(0px) scaleX(0.15)" },
        { opacity: 1, transform: `translateX(${d * 0.19}px) scaleX(0.75)`, offset: 0.18 },
        { opacity: 0.85, transform: `translateX(${d * 0.64}px) scaleX(1)`, offset: 0.6 },
        { opacity: 0, transform: `translateX(${d}px) scaleX(0.9)` },
      ],
      { at: T.meteor.start, dur: T.meteor.dur, ease: E.meteor, coda: true },
    );
    return () => a?.cancel();
  }, []);
  return (
    <div className="intro-meteor absolute top-[66px] left-[calc(50%-300px)] size-0 rotate-[154deg] max-sm:top-[56px] max-sm:left-[calc(50%+182px)] max-sm:rotate-[171deg]">
      <span
        ref={tail}
        className="absolute top-[-0.75px] right-0 h-[1.5px] w-[150px] origin-right rounded-[2px] opacity-0 max-sm:w-[100px]"
        style={{
          background: "linear-gradient(90deg, transparent, color-mix(in srgb, var(--star) 25%, transparent) 55%, color-mix(in srgb, var(--star) 95%, transparent))",
        }}
      >
        <span
          className="absolute top-[-1.75px] right-[-2px] size-[5px] rounded-full"
          style={{ background: "radial-gradient(closest-side, var(--star), transparent)" }}
        />
      </span>
    </div>
  );
}
