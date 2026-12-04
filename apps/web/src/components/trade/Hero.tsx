import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { cn } from "../../lib/cn";
import { introMode, useIntroDone } from "../../lib/intro";
import { marketMeta } from "../../lib/skate";
import { introAnimate, introNow, introRunning } from "../intro/engine";
import { useIntroEffect, useIntroMount } from "../intro/hooks";
import { css, E, rise, T } from "../intro/timeline";
import { fmtApy } from "../earn/fmt";
import { IssuerName } from "../earn/IssuerName";
import type { EarnHeadline } from "../earn/useEarnHeadline";
import { AssetMark, tokenIconUrl } from "../ui";
import { EASE, fmtLevShort, fmtPct0 } from "./lib";

export interface HeroItem {
  symbol: string;
  lev: number;
  /** Share of the perp funding bill saved, 0–1. */
  save: number;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isHeroItem = (v: unknown): v is HeroItem => {
  const i = v as Partial<Record<keyof HeroItem, unknown>> | null;
  return typeof i === "object" && i !== null && typeof i.symbol === "string" && isNum(i.lev) && isNum(i.save);
};

/** Reels as the app builds them: what useLastSeen may hand back for the headline (its `valid`). */
export const isHeroItems = (v: unknown): v is HeroItem[] => Array.isArray(v) && v.every(isHeroItem);

/** Earn's headline as useEarnHeadline builds it, or null. */
export function heroEarn(v: unknown): EarnHeadline | null {
  const e = v as Partial<Record<keyof EarnHeadline, unknown>> | null;
  return typeof e === "object" && e !== null && typeof e.symbol === "string" && isNum(e.apy) && isNum(e.lev) ? (v as EarnHeadline) : null;
}

/** What useLastSeen may hand back for Earn's line: one of the app's shape, or none (its `valid`). */
export const isHeroEarn = (v: unknown): v is EarnHeadline | null => v === null || heroEarn(v) !== null;

const NO_ITEMS: HeroItem[] = [];

const SPIN_MS = 4000;
/** Left-to-right stagger between the three reels. */
const STAGGER = 0.12;

/**
 * "Save 29% on a 3× NVDA long". Unlocked, the reels cycle through the markets where skate9 saves money (against
 * the cheapest perp, like the trade form), every ~4s, and after the last one show Earn's "Earn 8.2% on USDG at 5×" once when there's a
 * yield market, rolling piece by piece between the two lines. Hovering or focusing
 * the hero holds it still. Once the user types an amount, `locked` pins the long to their market and leverage. On the
 * first load of a session the eyebrow and the headline rise in and the reels roll into place; the cycle starts after.
 * With reduced motion the phases still alternate, as a plain swap, and the market stays put.
 */
export const Hero = memo(function Hero({
  items: given,
  locked,
  symbol,
  reserve,
  earn: givenEarn,
  earnRow,
}: {
  items: HeroItem[];
  /** The user's own market and leverage, compared with the cheapest perp. `null` (with an amount) hides the reels. */
  locked: HeroItem | null | undefined;
  /** The selected market: the eyebrow's asset when there are no reels, and where the cycle starts. */
  symbol: string;
  /** Hold the reels' space while funding loads, so the widget doesn't jump. */
  reserve: boolean;
  /** Earn's headline, for the second phase. null or a non-positive rate: longs only. */
  earn?: EarnHeadline | null;
  /**
   * The network lists a yield market, so the "Explore Earn" row has its place from the first paint (known from the
   * deployment, not from loaded data): the widget never moves when Earn's numbers land, nor on a network without one.
   */
  earnRow: boolean;
}) {
  // Both may be the last values seen, read back from localStorage for the first paint: only reels and an Earn line of
  // the app's own shape render, never one that throws mid-render (2026-10-29 final F-08).
  const items = useMemo(() => (Array.isArray(given) ? given.filter(isHeroItem) : NO_ITEMS), [given]);
  const earn = heroEarn(givenEarn);
  const reduced = useReducedMotion();
  const intro = useIntroMount("stage");
  const introDone = useIntroDone();
  const eyebrow = useRef<HTMLHeadingElement>(null);
  useIntroEffect(intro, () => [introAnimate(eyebrow.current, rise(10), { at: T.eyebrow.start, dur: T.eyebrow.dur })]);
  const [index, setIndex] = useState(() => Math.max(0, items.findIndex((i) => i.symbol === symbol)));
  // Data usually lands after mount: start the cycle on the selected market once it does.
  const [seeded, setSeeded] = useState(items.length > 0);
  if (!seeded && items.length > 0) {
    setSeeded(true);
    setIndex(Math.max(0, items.findIndex((i) => i.symbol === symbol)));
  }
  // One step every SPIN_MS through every long market, then Earn once: NVDA, cbBTC, MSTR, Earn, NVDA… (just the longs
  // without an Earn phase).
  const alternating = introDone && locked === undefined && items.length > 0 && !!earn && earn.apy > 0;
  const spinning = introDone && locked === undefined && !reduced && items.length > 1;
  const [step, setStep] = useState(0);
  const [held, setHeld] = useState(false);
  const ticking = (alternating || spinning) && !held;

  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setStep((s) => s + 1), SPIN_MS);
    return () => clearInterval(id);
  }, [ticking]);

  const pos = alternating ? step % (items.length + 1) : step;
  const phase = alternating && pos === items.length ? "earn" : "long";
  const marketStep = reduced ? 0 : phase === "earn" ? items.length - 1 : pos;
  const shown =
    locked === undefined ? items[(index + marketStep) % Math.max(items.length, 1)] : locked && locked.save > 0 ? locked : undefined;
  const earnShown = phase === "earn" ? earn : null;
  const name = earnShown ? (marketMeta(earnShown.symbol).issuer ?? marketMeta(earnShown.symbol).name) : marketMeta(shown?.symbol ?? symbol).name;
  const sentence = earnShown
    ? `Earn ${fmtApy(earnShown.apy)} on USDG at ${fmtLevShort(earnShown.lev)}`
    : shown
      ? `Save ${fmtPct0(shown.save)} on a ${fmtLevShort(shown.lev)} ${shown.symbol} long`
      : "";

  return (
    <section
      aria-labelledby="trade-h"
      className="flex w-full flex-col items-center gap-2.5 text-center sm:gap-4"
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setHeld(false)}
    >
      <h1 ref={eyebrow} id="trade-h" className="text-[13px] font-medium text-ink-2 sm:text-lg">
        <Roll id={phase}>{earnShown ? "Loop a yield-bearing dollar from" : "The cheapest way to get leverage on"}</Roll>{" "}
        <Roll id={name} delay={STAGGER * 2} className="font-semibold text-ink">
          {earnShown ? <IssuerName name={name} /> : name}
        </Roll>
      </h1>
      {shown || earnShown ? (
        <>
          <p className="sr-only">{sentence}</p>
          {/* Both lines share one grid cell while they swap, so the outgoing one rolls out where it stood. */}
          <div className="grid w-full place-items-center [&>*]:[grid-area:1/1]">
            <AnimatePresence initial={false}>
              {earnShown ? (
                <EarnLine key="earn" apy={earnShown.apy} lev={earnShown.lev} />
              ) : (
                <HeroLine key="long" shown={shown!} intro={intro} />
              )}
            </AnimatePresence>
          </div>
        </>
      ) : (
        reserve && <div aria-hidden className="h-[106px] sm:h-[72px]" />
      )}
      {earnRow && (
        // Earn's way in, shown with its phase. The row keeps its height either way, so the widget never jumps.
        <m.div className="flex h-5 items-center" initial={false} animate={{ opacity: earnShown ? 1 : 0 }} transition={{ duration: 0.3 }} inert={!earnShown}>
          <Link to="/earn" className="inline-flex items-center gap-1 text-sm font-medium text-ink-2 transition-colors hover:text-ink">
            Explore Earn
            <ArrowRight width={15} height={15} aria-hidden />
          </Link>
        </m.div>
      )}
    </section>
  );
});

/**
 * Inline text that rolls up to a new value and glides to its width, like a reel without the box: the eyebrow's lead-in
 * and its market or issuer name.
 */
function Roll({ id, delay = 0, className, children }: { id: string; delay?: number; className?: string; children: ReactNode }) {
  const measure = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = measure.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.offsetWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <m.span
      className="relative inline-flex justify-center overflow-hidden align-bottom"
      initial={false}
      animate={width === null ? undefined : { width }}
      transition={{ delay, duration: 0.4, ease: EASE }}
    >
      <span ref={measure} aria-hidden className={cn("pointer-events-none invisible absolute top-0 left-0 whitespace-nowrap", className)}>
        {children}
      </span>
      <AnimatePresence mode="popLayout" initial={false}>
        <m.span
          key={id}
          className={cn("inline-block whitespace-nowrap", className)}
          initial={{ y: "100%", opacity: 0 }}
          animate={{ y: "0%", opacity: 1, transition: { delay, duration: 0.4, ease: EASE } }}
          exit={{ y: "-100%", opacity: 0, transition: { delay, duration: 0.3, ease: EASE } }}
        >
          {children}
        </m.span>
      </AnimatePresence>
    </m.span>
  );
}

/** A phase change rolls each piece of the line out and the next line's pieces in, left to right, like reels. */
const PIECE = {
  enter: { y: "85%", opacity: 0, filter: "blur(6px)" },
  center: (i: number) => ({ y: "0%", opacity: 1, filter: "blur(0px)", transition: { delay: 0.1 + i * 0.05, duration: 0.5, ease: EASE } }),
  exit: (i: number) => ({ y: "-85%", opacity: 0, filter: "blur(6px)", transition: { delay: i * 0.035, duration: 0.32, ease: EASE } }),
};

function Piece({ i, children }: { i: number; children: ReactNode }) {
  return (
    <m.span custom={i} variants={PIECE} className="inline-flex">
      {children}
    </m.span>
  );
}

const LINE =
  "flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-2.5 text-[30px] leading-[1.15] font-semibold tracking-[-1px] whitespace-nowrap max-[379px]:text-[26px] sm:gap-x-3 sm:text-[44px] sm:tracking-[-1.6px]";

/**
 * "Earn 8.2% on USDG at 5×": Earn's headline, on the Earn page and as the Trade hero's second phase. Without `lev`
 * (a plain deposit, no loop): "Earn 3.6% on USDG". `upTo` quotes the best of several: "Earn up to 9.6% on USDG".
 */
export function EarnLine({ apy, lev, upTo }: { apy: number; lev?: number; upTo?: boolean }) {
  const pct = fmtApy(apy);
  const levText = lev === undefined ? null : fmtLevShort(lev);
  return (
    <m.div aria-hidden initial="enter" animate="center" exit="exit" className={LINE}>
      <span className="inline-flex items-center gap-2 sm:gap-3">
        <Piece i={0}>
          <span className="whitespace-nowrap text-ink/72">{upTo ? "Earn up to" : "Earn"}</span>
        </Piece>
        <Piece i={1}>
          <Reel id={pct} delay={0}>
            {pctCell(pct)}
          </Reel>
        </Piece>
      </span>
      <span className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-2.5 sm:gap-3">
        <Piece i={2}>
          <span className="text-ink/72">on</span>
        </Piece>
        <Piece i={3}>
          <Reel id="USDG" delay={STAGGER} asset>
            {assetCell("USDG")}
          </Reel>
        </Piece>
        {levText && (
          <>
            <Piece i={4}>
              <span className="text-ink/72">at</span>
            </Piece>
            <Piece i={5}>
              <Reel id={levText} delay={STAGGER * 2}>
                {levCell(levText)}
              </Reel>
            </Piece>
          </>
        )}
      </span>
    </m.div>
  );
}

export const pctCell = (v: string) => <span className="num glow-up text-up">{v}</span>;
export const levCell = (v: string) => <span className="num glow">{v}</span>;
export const assetCell = (symbol: string) => (
  <span className="inline-flex items-center gap-[7px] sm:gap-2.5">
    <span className="size-[22px] sm:size-[34px] [&>*]:!size-full">
      <AssetMark symbol={symbol} size={34} />
    </span>
    <span className="glow">{symbol}</span>
  </span>
);

/** What the reels roll past before landing, on the first load. */
const DECOYS = {
  save: ["38%", "72%", "24%", "47%"],
  lev: ["2×", "3.5×", "2.5×", "4×"],
  asset: ["TSLA", "MSTR", "AAPL", "META", "AMZN"],
};
const decoys = (list: string[], real: string) => list.filter((d) => d !== real);
if (introMode === "full")
  for (const s of DECOYS.asset) {
    const url = tokenIconUrl(s);
    if (url) new Image().src = url;
  }

/** Intro timing of the headline's nth piece (words and reel boxes, left to right). */
const lineAt = (i: number, shift: number) => ({ at: T.line.start + i * T.line.stagger + shift, dur: T.line.dur });

/** The headline. On the first load its words and boxes rise in turn while the reels roll in. */
function HeroLine({ shown, intro }: { shown: HeroItem; intro: boolean }) {
  // It waits for data, so it can mount late in the intro: then the whole line starts from now, stagger intact.
  const [on] = useState(() => intro && introRunning());
  const [shift] = useState(() => (on ? Math.max(0, introNow() - T.line.start) : 0));
  const done = useIntroDone();
  const save = useRef<HTMLSpanElement>(null);
  const onA = useRef<HTMLSpanElement>(null);
  const long = useRef<HTMLSpanElement>(null);
  useIntroEffect(on, () =>
    (
      [
        [save, 0],
        [onA, 2],
        [long, 5],
      ] as const
    ).map(([r, i]) => introAnimate(r.current, rise(14), lineAt(i, shift))),
  );
  const pct = fmtPct0(shown.save);
  const lev = fmtLevShort(shown.lev);
  const roll = (line: number, reel: number) => (on ? { line, reel, shift } : undefined);
  return (
    // The intro choreographs the first line itself; otherwise its pieces roll in.
    <m.div aria-hidden initial={on ? false : "enter"} animate="center" exit="exit" className={LINE}>
      {on && !done && (
        // The reels' motion blur: vertical only.
        <svg aria-hidden width="0" height="0" className="absolute">
          <filter id="skate-reel-blur" x="-5%" y="-40%" width="110%" height="180%">
            <feGaussianBlur stdDeviation="0 7" />
          </filter>
        </svg>
      )}
      <span className="inline-flex items-center gap-2 sm:gap-3">
        <Piece i={0}>
          <span ref={save} className="text-ink/72">
            Save
          </span>
        </Piece>
        <Piece i={1}>
          <Reel id={pct} delay={0} intro={roll(1, 0)} decoys={decoys(DECOYS.save, pct).map(pctCell)}>
            {pctCell(pct)}
          </Reel>
        </Piece>
      </span>
      <span className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-2.5 sm:gap-3">
        <Piece i={2}>
          <span ref={onA} className="text-ink/72">
            on a
          </span>
        </Piece>
        <Piece i={3}>
          <Reel id={lev} delay={STAGGER} intro={roll(3, 1)} decoys={decoys(DECOYS.lev, lev).map(levCell)}>
            {levCell(lev)}
          </Reel>
        </Piece>
        <Piece i={4}>
          <Reel id={shown.symbol} delay={STAGGER * 2} asset intro={roll(4, 2)} decoys={decoys(DECOYS.asset, shown.symbol).map(assetCell)}>
            {assetCell(shown.symbol)}
          </Reel>
        </Piece>
        <Piece i={5}>
          <span ref={long} className="text-ink/72">
            long
          </span>
        </Piece>
      </span>
    </m.div>
  );
}

/** A strip cell: one reel window tall (the box's 48 / 72 px less its border). */
const CELL = "flex h-[46px] shrink-0 items-center justify-center whitespace-nowrap sm:h-[70px]";

/**
 * One slot-machine window. A new value slides up into place (with a little blur) while the old one leaves the top;
 * the window's width follows the new value. A hidden copy of the value measures that width. On the first load it rolls
 * through `decoys` instead and lands on the value, sharp and motion-blurred copies of the strip crossfading.
 */
export function Reel({
  id,
  delay,
  asset,
  children,
  intro,
  decoys,
}: {
  id: string;
  delay: number;
  asset?: boolean;
  children: ReactNode;
  /** First load: this box's place in the headline, which reel it is, and how late the headline mounted. */
  intro?: { line: number; reel: number; shift: number };
  decoys?: ReactNode[];
}) {
  const measure = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = measure.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.offsetWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const done = useIntroDone();
  const [rollId] = useState(() => (intro && decoys?.length ? id : null));
  const rolling = rollId === id && !done;
  const cells = [...(decoys ?? []), children];
  const box = useRef<HTMLSpanElement>(null);
  const strips = useRef<HTMLSpanElement>(null);
  const sharp = useRef<HTMLSpanElement>(null);
  const blur = useRef<HTMLSpanElement>(null);
  useIntroEffect(!!intro, () => {
    if (!intro) return [];
    const at = T.reels.start + intro.reel * T.reels.stagger + intro.shift;
    const dur = T.reels.dur[intro.reel] ?? T.reels.dur[0];
    const n = cells.length;
    const y = (k: number) => `translateY(${(-k / n) * 100}%)`;
    return [
      introAnimate(box.current, rise(14), lineAt(intro.line, intro.shift)),
      introAnimate(
        strips.current,
        [
          { transform: y(0), easing: css(E.spin) },
          { transform: y(n - 1 + 0.06), offset: 0.84, easing: css(E.settle) },
          { transform: y(n - 1) },
        ],
        { at, dur, ease: "linear" },
      ),
      introAnimate(blur.current, [{ opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0, offset: 0.8 }, { opacity: 0 }], { at, dur, ease: "linear" }),
      introAnimate(sharp.current, [{ opacity: 0 }, { opacity: 0, offset: 0.48 }, { opacity: 1, offset: 0.78 }, { opacity: 1 }], {
        at,
        dur,
        ease: "linear",
      }),
    ];
  });

  return (
    <span
      ref={box}
      className={cn(
        "relative inline-flex h-12 items-center overflow-hidden rounded-xl border border-ink/[0.09] bg-glass-reel sm:h-[72px] sm:rounded-2xl",
        asset ? "pr-[9px] pl-1.5 sm:pr-[13px] sm:pl-[9px]" : "px-2.5 sm:px-3.5",
      )}
    >
      <span ref={measure} aria-hidden className="pointer-events-none invisible absolute top-0 left-0 inline-flex whitespace-nowrap">
        {children}
      </span>
      <m.span
        className="relative flex h-full items-center justify-center"
        initial={false}
        animate={width === null ? undefined : { width }}
        transition={{ delay, duration: 0.45, ease: EASE }}
      >
        {rolling ? (
          <>
            {/* Holds the window at the value's width while the strip rolls past. */}
            <span aria-hidden className="invisible flex shrink-0 items-center whitespace-nowrap">
              {children}
            </span>
            <IntroStrip cells={cells} strips={strips} sharp={sharp} blur={blur} />
          </>
        ) : (
          <AnimatePresence initial={false} mode="popLayout">
            <m.span
              key={id}
              className="flex shrink-0 items-center whitespace-nowrap"
              initial={{ y: "85%", opacity: 0, filter: "blur(6px)" }}
              animate={{ y: "0%", opacity: 1, filter: "blur(0px)", transition: { delay, duration: 0.5, ease: EASE } }}
              exit={{ y: "-85%", opacity: 0, filter: "blur(6px)", transition: { delay, duration: 0.35, ease: EASE } }}
            >
              {children}
            </m.span>
          </AnimatePresence>
        )}
      </m.span>
    </span>
  );
}

/** The intro's reel strip, resting on its last cell (the real value). */
function IntroStrip({
  cells,
  strips,
  sharp,
  blur,
}: {
  cells: ReactNode[];
  strips: Ref<HTMLSpanElement>;
  sharp: Ref<HTMLSpanElement>;
  blur: Ref<HTMLSpanElement>;
}) {
  const list = cells.map((c, i) => (
    <span key={i} className={CELL}>
      {c}
    </span>
  ));
  return (
    <span
      ref={strips}
      aria-hidden
      className="absolute inset-x-0 top-0"
      style={{ transform: `translateY(${(-(cells.length - 1) / cells.length) * 100}%)` }}
    >
      <span ref={sharp} className="flex flex-col">
        {list}
      </span>
      <span ref={blur} className="absolute inset-0 flex flex-col opacity-0" style={{ filter: "url(#skate-reel-blur)" }}>
        {list}
      </span>
    </span>
  );
}
