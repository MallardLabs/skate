import { useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowRight, X } from "lucide-react";
import { AnimatePresence, m, useIsPresent, useReducedMotion, type Variants } from "motion/react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useAccount } from "wagmi";
import { cn } from "../../lib/cn";
import { openConnect } from "../../lib/connect";
import { closeOnboarding } from "../../lib/onboarding";
import { lockScroll } from "../../lib/scrollLock";
import { Logo, MatchboxCredit } from "../brand";
import { useTourNumbers, type TourNumbers } from "./useTourNumbers";
import { fmtLevShort, PANEL_BG, PanelSizeProvider, SpaceArt, StepVisual, useElementSize } from "./visuals";

const EASE = [0.22, 1, 0.36, 1] as const;
const COUNT = 4;
const LAST = COUNT - 1;

type Tone = "ink" | "dim" | "up";
interface StepCopy {
  eyebrow: string;
  lines: [[string, Tone], [string, Tone]];
  body: string;
}

function stepCopy(step: number, n: TourNumbers): StepCopy {
  switch (step) {
    case 0:
      return {
        eyebrow: "", // the logo stands in for it
        lines: [["Leverage,", "ink"], ["for less.", "up"]],
        body: "Long stocks and crypto, or earn on dollars. You pay interest only on what you borrow.",
      };
    case 1:
      return {
        eyebrow: "How it works",
        lines: [["Four steps,", "dim"], ["one transaction.", "ink"]],
        body: "Deposit, borrow, swap and supply at once. You keep custody and can close anytime.",
      };
    case 2:
      return {
        eyebrow: "Know your risk",
        lines: [["Bigger moves,", "ink"], ["both ways.", "dim"]],
        body: `At ${fmtLevShort(n.lev)}, ${n.symbol} liquidates after a ${Math.round(n.drop * 100)}% drop. Stocks can gap at the open, so leave room.`,
      };
    default:
      return {
        eyebrow: "Get started",
        lines: [["Open your", "dim"], ["first long.", "ink"]],
        body: "It's testnet, so tokens are free. Connect your wallet, then mint some.",
      };
  }
}

const TONE: Record<Tone, string> = { ink: "text-ink", dim: "text-ink-2", up: "text-up" };

/** Steps slide in from the side you're heading to and out the other way, crossfading. */
const slide = (dist: number): Variants => ({
  enter: (dir: number) => ({ x: dir * dist, opacity: 0 }),
  center: { x: 0, opacity: 1, transition: { duration: 0.38, ease: EASE } },
  exit: (dir: number) => ({ x: -dir * dist, opacity: 0, transition: { duration: 0.2, ease: [0.4, 0, 1, 1] } }),
});
const copySlide = slide(24);
const visualSlide = slide(48);

const btn =
  "inline-flex h-[38px] items-center justify-center rounded-full text-sm whitespace-nowrap transition-[background-color,color,border-color,transform] duration-150 active:scale-[0.98] max-sm:h-11 max-sm:text-[15px]";
const ghostBtn = cn(btn, "px-3.5 font-medium text-ink-2 hover:text-ink");
const outlineBtn = cn(btn, "gap-1.5 border border-line-strong font-semibold text-ink hover:bg-ink/[0.06]");
const solidBtn = cn(btn, "border border-transparent bg-ink px-[18px] font-semibold text-void hover:bg-ink/90 max-sm:px-5");

/** The tour, mounted on first open. Closed, it renders nothing. */
export default function OnboardingDialog({ open }: { open: boolean }) {
  return <AnimatePresence>{open && <Tour key="tour" />}</AnimatePresence>;
}

function Tour() {
  const [[step, dir], setState] = useState<[number, number]>([0, 1]);
  const [moved, setMoved] = useState(false);
  const n = useTourNumbers();
  const { isConnected } = useAccount();
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const present = useIsPresent();
  const reduce = useReducedMotion();
  const dialog = useRef<HTMLDivElement>(null);
  const id = useId();

  const go = useCallback((delta: 1 | -1) => {
    setState((s) => {
      const to = s[0] + delta;
      return to < 0 || to > LAST ? s : [to, delta];
    });
    setMoved(true);
  }, []);

  // Focus, keyboard and scroll lock, while present (not during the exit fade, so a drawer opening next keeps focus).
  useEffect(() => {
    if (!present) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const unlock = lockScroll();
    const raf = requestAnimationFrame(() => dialog.current?.focus({ preventScroll: true }));
    const focusables = () =>
      [
        ...(dialog.current?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? []),
      ].filter((el) => !el.closest("[inert]"));
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeOnboarding();
        return;
      }
      if (e.key === "Tab") {
        const f = focusables();
        const first = f[0];
        const last = f[f.length - 1];
        if (!first || !last) {
          e.preventDefault();
          return;
        }
        const active = document.activeElement;
        const inside = !!active && !!dialog.current?.contains(active) && active !== dialog.current;
        if (e.shiftKey && (!inside || active === first)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (!inside || active === last)) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        go(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        go(-1);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey);
      unlock();
      opener?.focus({ preventScroll: true });
    };
  }, [present, go]);

  const copy = stepCopy(step, n);
  const last = step === LAST;

  const primary = () => {
    if (!last) return go(1);
    closeOnboarding();
    if (!isConnected) openConnect();
    else if (path !== "/") void navigate({ to: "/" });
  };
  const toFaucet = () => {
    closeOnboarding();
    void navigate({ to: "/faucet" });
  };

  let extra: ReactNode = null;
  if (step === 0) extra = <MatchboxCredit />;
  else if (step === LAST)
    extra = (
      <div className="pt-1">
        <button type="button" onClick={toFaucet} className={cn(outlineBtn, "px-4")}>
          Get test tokens
        </button>
      </div>
    );

  return (
    <div className="fixed inset-0 z-dialog flex items-center justify-center sm:p-4" style={present ? undefined : { pointerEvents: "none" }}>
      <m.div
        aria-hidden
        className="absolute inset-0 bg-scrim backdrop-blur-[8px]"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, transition: { duration: 0.3 } }}
        exit={{ opacity: 0, transition: { duration: 0.2 } }}
        onClick={closeOnboarding}
      />
      <m.div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title-${step}`}
        aria-describedby={`${id}-body-${step}`}
        tabIndex={-1}
        initial={{ opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1, transition: { type: "spring", stiffness: 380, damping: 34 } }}
        exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.18, ease: [0.4, 0, 1, 1] } }}
        className={cn(
          "relative flex h-full w-full flex-col bg-panel px-2 pt-2 outline-none",
          "sm:h-[min(540px,100%)] sm:w-[min(880px,100%)] sm:flex-row-reverse sm:rounded-card sm:border sm:border-line-strong sm:p-2",
          "sm:shadow-tour",
        )}
      >
        <Visual step={step} dir={dir} n={n} />

        <div className="flex flex-1 flex-col justify-between [overflow-x:clip] sm:min-w-0 sm:pt-9 sm:pr-8 sm:pb-7 sm:pl-9">
          <div className="relative @container max-sm:px-5 max-sm:pt-7">
            <AnimatePresence mode="popLayout" initial={false} custom={dir}>
              <m.div
                key={step}
                custom={dir}
                variants={copySlide}
                initial="enter"
                animate="center"
                exit="exit"
                className="flex flex-col items-start gap-4 sm:gap-5"
              >
                {step === 0 ? (
                  <span role="img" aria-label="skate9">
                    <Logo />
                  </span>
                ) : (
                  <p className="text-sm font-medium text-ink-2">{copy.eyebrow}</p>
                )}
                <h2
                  id={`${id}-title-${step}`}
                  className="font-display text-[min(34px,10.4cqw)] leading-[1.12] font-medium tracking-[-0.04em] sm:text-[min(40px,10.4cqw)]"
                >
                  {copy.lines.map(([text, tone]) => (
                    <span key={text} className={cn("block", TONE[tone])}>
                      {text}
                    </span>
                  ))}
                </h2>
                <p id={`${id}-body-${step}`} className="text-base leading-[1.55] text-ink-2">
                  {copy.body}
                  {/* The banner saying so sits in the inert art panel, so screen readers hear it here. */}
                  {!n.live && !last && <span className="sr-only"> The numbers shown are examples.</span>}
                </p>
                {extra}
              </m.div>
            </AnimatePresence>
          </div>

          <div className="flex items-center justify-between gap-3 max-sm:px-5 max-sm:pt-4 max-sm:pb-[calc(36px+env(safe-area-inset-bottom))]">
            <div role="img" aria-label={`Step ${step + 1} of ${COUNT}`} className="flex items-center gap-1.5">
              {Array.from({ length: COUNT }, (_, i) => (
                <m.span
                  key={i}
                  className="block h-1.5 rounded-[3px] bg-ink"
                  initial={false}
                  animate={{ width: i === step ? 20 : 6, opacity: i === step ? 1 : 0.2 }}
                  transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 40 }}
                />
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={step === 0 ? closeOnboarding : () => go(-1)} className={ghostBtn}>
                {step === 0 ? "Skip" : "Back"}
              </button>
              <button
                type="button"
                onClick={primary}
                className={last ? solidBtn : cn(outlineBtn, "pr-3.5 pl-[18px] max-sm:pr-4 max-sm:pl-5")}
              >
                {last ? (isConnected ? "Start trading" : "Connect wallet") : "Next"}
                {!last && <ArrowRight width={16} height={16} aria-hidden />}
              </button>
            </div>
          </div>
          <p className="sr-only" aria-live="polite">
            {moved ? `Step ${step + 1} of ${COUNT}. ${copy.lines.map(([t]) => t).join(" ")} ${copy.body}` : ""}
          </p>
        </div>
        {/* Phones have no Escape key or visible scrim, so they get a close button over the art. */}
        <button
          type="button"
          onClick={closeOnboarding}
          aria-label="Close"
          className="absolute top-[18px] right-[18px] flex size-9 items-center justify-center rounded-full bg-void/40 text-ink-2 backdrop-blur-sm transition-colors hover:text-ink sm:hidden"
        >
          <X width={18} height={18} aria-hidden />
        </button>
      </m.div>
    </div>
  );
}

/** The right-hand panel (the top on phones): sky and horizon, with the step's vignette sliding over them. */
function Visual({ step, dir, n }: { step: number; dir: number; n: TourNumbers }) {
  const ref = useRef<HTMLDivElement>(null);
  const size = useElementSize(ref);
  return (
    <div
      ref={ref}
      inert
      className={cn(
        "relative isolate flex min-h-0 shrink basis-[440px] items-center justify-center overflow-hidden rounded-[20px] border border-line",
        "sm:h-full sm:w-[min(400px,46.3%)] sm:shrink-0 sm:basis-auto",
      )}
      style={{ background: PANEL_BG }}
    >
      <SpaceArt />
      {!n.live && step < LAST && (
        <p className="absolute inset-x-0 bottom-0 z-10 bg-void/45 px-4 py-2.5 text-center text-xs font-medium text-ink-2 backdrop-blur-sm">
          Example numbers. Live prices didn't load.
        </p>
      )}
      <PanelSizeProvider value={size}>
        <AnimatePresence mode="popLayout" initial={false} custom={dir}>
          <m.div key={step} custom={dir} variants={visualSlide} initial="enter" animate="center" exit="exit" className="relative">
            <StepVisual step={step} n={n} />
          </m.div>
        </AnimatePresence>
      </PanelSizeProvider>
    </div>
  );
}
