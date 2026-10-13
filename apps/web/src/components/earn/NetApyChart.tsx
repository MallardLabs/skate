import { m, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { breakEvenBorrow, netApy } from "../../lib/earn";
import { fmtApy, fmtApySigned, fmtRate, fmtRateShort } from "./fmt";

const W = 376;
const H = 168;
const mix = (pct: number) => `color-mix(in oklab, var(--ink) ${pct}%, transparent)`;

/** Eases `target` in over `ms` (quartic out, like AnimatedNumber); jumps straight there with reduced motion. */
function useTween(target: readonly number[], ms = 420): readonly number[] {
  const reduced = useReducedMotion();
  const [shown, setShown] = useState(target);
  const at = useRef(target);
  const key = target.join();
  useEffect(() => {
    const from = at.current;
    if (reduced || from.length !== target.length) {
      at.current = target;
      setShown(target);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number) => {
      const k = Math.min((t - t0) / ms, 1);
      const e = 1 - (1 - k) ** 4;
      at.current = from.map((f, i) => f + (target[i]! - f) * e);
      setShown(at.current);
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [key]); // each glide keeps the target it started with
  return shown;
}

/**
 * Net APY as the borrow rate moves, at leverage `lev`: one falling line, green while it earns, red past break-even,
 * the native yield dashed across, and a dot on today's borrow rate. The pointer moves the dot to ask "what if the rate
 * were…". `ghostLev` draws the current leverage faintly behind a previewed change. Everything glides when any input
 * moves, so the scale, the line and the markers stay in step.
 */
export function NetApyChart({
  yieldApy,
  borrowApy,
  lev,
  ghostLev,
  className,
}: {
  yieldApy: number;
  borrowApy: number;
  lev: number;
  ghostLev?: number;
  className?: string;
}) {
  const gid = useId();
  const box = useRef<HTMLDivElement>(null);
  const [boxW, setBoxW] = useState(W);
  const [pointer, setPointer] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBoxW(el.offsetWidth || W));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // The x axis runs to 10%, or further when the borrow rate itself climbs past ~6%.
  const xMaxTarget = Math.max(0.1, Math.ceil((borrowApy * 1.6) / 0.05) * 0.05);
  const [L, G, y, b, xMax] = useTween([lev, ghostLev ?? lev, yieldApy, borrowApy, xMaxTarget]) as [number, number, number, number, number];
  const ghost = ghostLev !== undefined && Math.abs(ghostLev - lev) >= 0.01;

  // The y range fits both lines, today's yield and zero, with a little air.
  const ends = ghost ? [netApy(y, 0, Math.max(L, G)), netApy(y, xMax, Math.max(L, G))] : [netApy(y, 0, L), netApy(y, xMax, L)];
  const hi = Math.max(ends[0]!, y, 0);
  const lo = Math.min(ends[1]!, 0);
  const span = Math.max(hi - lo, 0.01);
  const Y1 = hi + span * 0.075;
  const Y0 = lo - span * 0.05;
  const sx = (x: number) => (x / xMax) * W;
  const sy = (v: number) => ((Y1 - v) / (Y1 - Y0)) * H;
  const pctX = (x: number) => `${(sx(x) / W) * 100}%`;

  const net = (x: number, l: number) => netApy(y, x, l);
  const line = (l: number) => `M 0 ${sy(net(0, l))} L ${W} ${sy(net(xMax, l))}`;
  const zy = sy(0);
  const be = breakEvenBorrow(y, L);
  const beX = Math.min(be, xMax);
  const gain = `M 0 ${sy(net(0, L))} L ${sx(beX)} ${sy(net(beX, L))} L ${sx(beX)} ${zy} L 0 ${zy} Z`;
  const loss = be < xMax ? `M ${sx(be)} ${zy} L ${W} ${sy(net(xMax, L))} L ${W} ${zy} Z` : "";
  const showBe = be < xMax;
  // The label sits left of the dot, or right of it when it's close to the left edge.
  const beLeft = sx(be) > 150;

  const hover = Math.min(Math.max(pointer ?? b, 0), xMax);
  const hoverNet = net(hover, L);
  const dotY = sy(hoverNet);
  // The tooltip rides up and to the right of the dot, flipping where the box runs out (it's about 140px wide).
  const flipX = (sx(hover) / W) * boxW + 14 + 140 > boxW;
  const below = dotY < 44;
  const nowLabel = sx(b) > 36 && sx(b) < W - 44;

  const onMove = (clientX: number) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    setPointer(Math.min(Math.max(((clientX - r.left) / r.width) * xMax, 0), xMax));
  };

  return (
    <div className={cn("relative", className)}>
      <div
        ref={box}
        className="relative h-[168px] touch-pan-y"
        onPointerMove={(e) => onMove(e.clientX)}
        onPointerLeave={() => setPointer(null)}
        role="img"
        aria-label={`Net APY at ${lev.toFixed(2)}×: ${fmtApy(netApy(yieldApy, borrowApy, lev))} at today's ${fmtApy(borrowApy)} borrow rate${
          Number.isFinite(breakEvenBorrow(yieldApy, lev)) ? `, zero at a ${fmtRate(breakEvenBorrow(yieldApy, lev))} borrow rate` : ""
        }`}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" aria-hidden>
          <defs>
            <linearGradient id={`${gid}-up`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--up)" style={{ stopOpacity: "var(--area-up)" }} />
              <stop offset="1" stopColor="var(--up)" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${gid}-down`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--down)" style={{ stopOpacity: "var(--area-down)" }} />
              <stop offset="1" stopColor="var(--down)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <m.path initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.5, delay: 0.2 }} d={gain} fill={`url(#${gid}-up)`} />
          {loss && <path d={loss} fill={`url(#${gid}-down)`} />}
          <line x1={0} x2={W} y1={zy} y2={zy} stroke={mix(12)} vectorEffect="non-scaling-stroke" />
          <line x1={0} x2={W} y1={sy(y)} y2={sy(y)} stroke={mix(35)} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          {ghost && (
            <path d={line(G)} fill="none" stroke={mix(25)} strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          )}
          <m.path
            initial={{ pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
            d={line(L)}
            fill="none"
            stroke="var(--ink)"
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
            style={{ filter: "var(--glow-line)" }}
          />
        </svg>

        <span aria-hidden className="num absolute left-0.5 text-[11px] font-semibold text-ink-2" style={{ top: sy(y) - 17 }}>
          Native {fmtApy(y)}
        </span>

        {showBe && (
          <>
            <span
              aria-hidden
              className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-panel bg-down"
              style={{ left: pctX(be), top: zy }}
            />
            <span
              aria-hidden
              className={cn("num absolute text-[11px] font-semibold whitespace-nowrap text-down", beLeft ? "-translate-x-full pr-1" : "pl-2")}
              style={{ left: pctX(be), top: zy + 6 }}
            >
              Break-even {fmtRate(be)}
            </span>
          </>
        )}

        <span
          aria-hidden
          className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-panel bg-ink shadow-dot"
          style={{ left: pctX(hover), top: dotY }}
        />
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute flex items-center gap-1.5 rounded-[10px] border border-line-strong bg-chip px-2.5 py-1.5 text-xs whitespace-nowrap",
            flipX && "-translate-x-full",
          )}
          style={{ left: `calc(${pctX(hover)} ${flipX ? "-" : "+"} 14px)`, top: below ? dotY + 12 : dotY - 38 }}
        >
          <span className="num font-medium text-ink-2">Borrow {fmtApy(hover)}</span>
          <span className={cn("num font-bold", hoverNet >= 0 ? "text-up" : "text-down")}>{fmtApySigned(hoverNet)}</span>
        </div>
      </div>
      <div aria-hidden className="relative mt-2.5 h-3.5 text-[11px] font-medium">
        <span className="num absolute left-0 text-ink-3">0%</span>
        {nowLabel && (
          <span className="num absolute -translate-x-1/2 font-semibold text-ink-2" style={{ left: pctX(b) }}>
            {fmtApy(b)}
          </span>
        )}
        <span className="num absolute right-0 text-ink-3">{fmtRateShort(xMaxTarget)}</span>
      </div>
    </div>
  );
}
