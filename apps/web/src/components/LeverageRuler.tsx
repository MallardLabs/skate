import { m } from "motion/react";
import { useRef, useState, type CSSProperties, type Ref } from "react";
import { cn } from "../lib/cn";
import { useIntroDone } from "../lib/intro";
import { introAnimate, introNow, introRunning } from "./intro/engine";
import { useIntroEffect } from "./intro/hooks";
import { E, fadeIn, needleAt, T } from "./intro/timeline";
import { AnimatedNumber } from "./ui";

/**
 * The big leverage number (Unbounded, softly glowing). Rolls between values. With `intro`, on the first load of a
 * session it rolls up from 1× in step with the ruler's needle.
 */
export function LeverageReadout({ value, className, intro, ref }: { value: number; className?: string; intro?: boolean; ref?: Ref<HTMLSpanElement> }) {
  const [on] = useState(() => !!intro && introRunning());
  const done = useIntroDone();
  const roll = on && !done ? { from: 1, delay: T.needle.start - introNow(), duration: T.needle.dur, clock: introNow } : {};
  return <AnimatedNumber ref={ref} value={value} format={(v) => `${v.toFixed(2)}×`} className={cn("display glow text-[44px]", className)} {...roll} />;
}

/**
 * A blade-like tick ruler from 1× to the market's cap. Ticks light up to the current value and a glowing needle marks
 * it; `now` marks an open position's current leverage. A native range input sits invisibly on top, so dragging,
 * clicking and arrow keys all work. With `intro`, on the first load of a session the needle sweeps up from 1× and the
 * ticks and labels light as it passes.
 */
export function LeverageRuler({
  value,
  onChange,
  min = 1.1,
  max,
  now,
  label = "Leverage",
  valueText,
  disabled,
  intro,
  className,
  ref,
}: {
  value: number;
  onChange: (v: number) => void;
  /** Lowest selectable leverage. */
  min?: number;
  /** Highest selectable leverage (the SDK's recommendedMax). */
  max: number;
  /** An open position's current leverage, drawn as a grey marker. */
  now?: number;
  label?: string;
  /** Screen-reader description of the value, e.g. the liquidation distance. */
  valueText?: string;
  disabled?: boolean;
  /** Join the first-load intro (the trade widget). */
  intro?: boolean;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  const lo = 1;
  // A cap under 2× (a low-LLTV market like mainnet NVDA's 1.5×) gets a short ruler of its own, ending at the cap.
  const short = max < 2;
  const hi = short ? Math.max(Math.floor(max * 20) / 20, 1.2) : Math.max(Math.floor(max * 10) / 10, 2);
  // A tick every 0.1×, or every 0.2× on long rulers (Earn's 7.4×) so they don't turn into a comb, or every 0.025×
  // on short ones. Whole numbers (quarters on short rulers) always get one, and so does a cap that falls between steps.
  const unit = short ? 0.025 : hi - lo > 5 ? 0.2 : 0.1;
  const ticks: number[] = [];
  for (let i = 0; lo + i * unit <= hi + 1e-9; i++) ticks.push(Math.round((lo + i * unit) * 1000) / 1000);
  if (ticks.at(-1)! < hi - 1e-9) ticks.push(hi);
  const pct = (v: number) => ((Math.min(Math.max(v, lo), hi) - lo) / (hi - lo)) * 100;
  const clamp = (v: number) => Math.round(Math.min(Math.max(v, min), Math.min(max, hi)) * 100) / 100;
  const major = short ? 4 : 1;
  const isMajor = (t: number) => Math.abs(t * major - Math.round(t * major)) < 1e-9;
  const lit = (t: number) => t <= value + 1e-9;

  // First load: the needle's track slides up from 1× (its `translate`, under the spring's transform) while ticks go
  // from dim to lit (opacity) and labels crossfade to lit (an overlay, until the intro is done) as it passes them.
  const [on] = useState(() => !!intro && introRunning());
  const done = useIntroDone();
  const track = useRef<HTMLSpanElement>(null);
  const tickRow = useRef<HTMLDivElement>(null);
  const labelRow = useRef<HTMLDivElement>(null);
  useIntroEffect(on, () => {
    const v = Math.min(Math.max(value, lo), hi);
    if (v <= lo) return [];
    const passes = (t: number) => needleAt((t - lo) / (v - lo));
    const anims = [
      introAnimate(track.current, [{ translate: `${-pct(v)}% 0` }, { translate: "0 0" }], { at: T.needle.start, dur: T.needle.dur, ease: E.quart }),
    ];
    ticks.forEach((t, i) => {
      if (t > lo + 1e-9 && t <= v + 1e-9)
        anims.push(introAnimate(tickRow.current?.children[i], [{ opacity: 0.2 }, { opacity: 1 }], { at: passes(t), dur: 110, ease: "linear" }));
    });
    labelRow.current?.querySelectorAll<HTMLElement>("[data-lights]").forEach((el) => {
      anims.push(introAnimate(el, fadeIn, { at: passes(Number(el.dataset.lights)), dur: 200, ease: E.fade }));
    });
    return anims;
  });
  const tickLabel = (t: number, place: string, style?: CSSProperties) => {
    const lights = on && !done && lit(t) && t > lo + 1e-9;
    return (
      <span
        key={t}
        className={cn("num absolute top-[34px] text-xs font-medium", place, lit(t) && !lights ? "text-ink-2" : "text-ink-3")}
        style={style}
      >
        {t}×
        {lights && (
          <span data-lights={t} className="absolute inset-0 text-ink-2">
            {t}×
          </span>
        )}
      </span>
    );
  };

  return (
    <div ref={ref} className={cn("ruler relative h-12 select-none", disabled && "pointer-events-none opacity-50", className)}>
      <div ref={tickRow} aria-hidden className="absolute inset-x-0 top-0 h-7">
        {ticks.map((t) => (
          <span
            key={t}
            className={cn(
              "absolute top-0 w-0.5 -translate-x-1/2 rounded-full transition-colors duration-150",
              isMajor(t) ? "h-4" : "h-[9px]",
              lit(t) ? "bg-ink" : "bg-ink/20",
            )}
            style={{ left: `${pct(t)}%` }}
          />
        ))}
      </div>
      {now !== undefined && (
        <span aria-hidden className="absolute top-0 h-[22px] w-0.5 -translate-x-1/2 rounded-full bg-ink/55" style={{ left: `${pct(now)}%` }} />
      )}
      {/* The needle rides a full-width track moved by a share of its own width: a transform, not `left`. The track starts
          one width to the left with the needle on its right end, so it never overflows to the right (where it would make
          the page scroll sideways when nothing above clips it). */}
      <m.span
        ref={track}
        aria-hidden
        className="pointer-events-none absolute top-0 right-full h-7 w-full"
        initial={false}
        animate={{ x: `${pct(value)}%` }}
        transition={{ type: "spring", stiffness: 700, damping: 45 }}
      >
        <span className="absolute top-0 right-0 h-7 w-[3px] translate-x-1/2 rounded-full bg-ink shadow-needle" />
      </m.span>
      <div ref={labelRow} aria-hidden>
        {/* The cap, when it isn't a whole number (NVDA 3.5×, MSTR 2.3×). Too close to the last whole one (7.4× by 7×), it
            takes that label's place. */}
        {!isMajor(hi) && tickLabel(hi, "right-0 translate-x-1/2")}
        {ticks
          .filter((t) => isMajor(t) && !(t === Math.floor(hi) && !isMajor(hi) && (hi - t) / (hi - lo) < 0.08))
          .map((t) => tickLabel(t, "-translate-x-1/2", { left: `${pct(t)}%` }))}
      </div>
      <input
        type="range"
        aria-label={label}
        aria-valuetext={valueText ?? `${value.toFixed(2)} times`}
        className="ruler-range absolute inset-y-0"
        style={{ left: -12, width: "calc(100% + 24px)" }}
        min={lo}
        max={hi}
        // The scale starts at 1× so the needle lines up with the ticks; the least it takes is `min`.
        aria-valuemin={min}
        step={0.05}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(clamp(Number(e.target.value)))}
      />
    </div>
  );
}
