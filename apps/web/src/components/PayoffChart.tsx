import { m } from "motion/react";
import { useId, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { fmtPrice, fmtUsd } from "../lib/format";

const W = 376;
const H = 168;

/**
 * Profit and loss on equity as the price moves. One line, soft green/red fills, the liquidation point marked on the
 * line, and a tooltip that follows the pointer. Losses run all the way to −100%: past liquidation a price gap can wipe
 * the deposit, so the line never flattens out early. `ghost` draws a second, faint line (e.g. the current leverage
 * while previewing a change).
 */
export function PayoffChart({
  symbol,
  price,
  equityUsd,
  leverage,
  liqPrice,
  ghost,
  defaultMove = 0.1,
  className,
}: {
  symbol: string;
  price: number;
  equityUsd: number;
  leverage: number;
  liqPrice: number | null;
  ghost?: { leverage: number };
  /** Price move the tooltip rests on when the pointer isn't over the chart (0.1 = +10%). */
  defaultMove?: number;
  className?: string;
}) {
  const gid = useId();
  const box = useRef<HTMLDivElement>(null);
    // The pointer wins while it's over the chart; otherwise the marker rests on `defaultMove`, which callers can drive.
  const [pointer, setPointer] = useState<number | null>(null);

  const dist = liqPrice !== null && price > 0 ? 1 - liqPrice / price : null;
  const X0 = -Math.max(0.35, Math.min(0.7, (dist ?? 0) + 0.08), Math.min(0.7, -defaultMove + 0.05));
  const X1 = Math.max(0.35, Math.min(0.7, defaultMove + 0.05));
  const topL = Math.max(leverage, ghost?.leverage ?? 0);
  const Y0 = -1.25;
  const Y1 = Math.max(0.5, topL * X1 + 0.08);
  const sx = (x: number) => ((x - X0) / (X1 - X0)) * W;
  const sy = (y: number) => ((Y1 - y) / (Y1 - Y0)) * H;
  const pnl = (x: number, L: number) => Math.max(-1, L * x);
  // Same three-point shape for every leverage, so the line can morph smoothly between them.
  const linePath = (L: number) => {
    const wipe = Math.max(X0, -1 / L);
    return `M 0 ${sy(pnl(X0, L))} L ${sx(wipe)} ${sy(pnl(wipe, L))} L ${W} ${sy(pnl(X1, L))}`;
  };
  const L = leverage;
  const zx = sx(0);
  const zy = sy(0);
  const wipe = Math.max(X0, -1 / L);
  const gainPath = `M ${zx} ${zy} L ${W} ${sy(pnl(X1, L))} L ${W} ${zy} Z`;
  const lossPath = `M ${zx} ${zy} L ${sx(wipe)} ${sy(pnl(wipe, L))} L 0 ${sy(pnl(X0, L))} L 0 ${zy} Z`;

  const pctX = (x: number) => `${(sx(x) / W) * 100}%`;
  const pctY = (y: number) => `${(sy(y) / H) * 100}%`;
  const hover = Math.min(Math.max(pointer ?? defaultMove, X0), X1);
  const hoverPnl = pnl(hover, L);
  const usd = equityUsd * hoverPnl;
  const showLiq = dist !== null && dist > 0 && -dist >= X0;
  const showFloor = -1 / L >= X0;

  const onMove = (clientX: number) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    const x = X0 + ((clientX - r.left) / r.width) * (X1 - X0);
    setPointer(Math.min(Math.max(x, X0), X1));
  };

  return (
    <div className={cn("relative", className)}>
      <div
        ref={box}
        className="relative h-[168px] touch-pan-y"
        onPointerMove={(e) => onMove(e.clientX)}
        onPointerLeave={() => setPointer(null)}
        role="img"
        aria-label={`Payoff at ${L.toFixed(2)}×: ${symbol} at ${fmtPrice(price * (1 + defaultMove))} (${Math.round(defaultMove * 100)}%) makes ${fmtUsd(equityUsd * pnl(defaultMove, L))}${showLiq ? `; liquidation at ${fmtUsd(liqPrice)}` : ""}`}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" aria-hidden>
          <defs>
            <linearGradient id={`${gid}-up`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--up)" style={{ stopOpacity: "var(--area-up)" }} />
              <stop offset="1" stopColor="var(--up)" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${gid}-down`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="var(--down)" style={{ stopOpacity: "var(--area-down)" }} />
              <stop offset="1" stopColor="var(--down)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <m.path initial={false} animate={{ d: gainPath }} fill={`url(#${gid}-up)`} />
          <m.path initial={false} animate={{ d: lossPath }} fill={`url(#${gid}-down)`} />
          <line x1={0} x2={W} y1={zy} y2={zy} stroke="color-mix(in srgb, var(--ink) 12%, transparent)" vectorEffect="non-scaling-stroke" />
          {ghost && (
            <m.path
              initial={false}
              animate={{ d: linePath(ghost.leverage) }}
              fill="none"
              stroke="color-mix(in srgb, var(--ink) 25%, transparent)"
              strokeWidth={1.5}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
          <m.path
            initial={{ pathLength: 0, d: linePath(L) }}
            animate={{ pathLength: 1, d: linePath(L) }}
            transition={{ pathLength: { duration: 0.9, ease: [0.22, 1, 0.36, 1] }, d: { type: "spring", stiffness: 300, damping: 34 } }}
            fill="none"
            stroke="var(--ink)"
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
            style={{ filter: "var(--glow-line)" }}
          />
        </svg>

        {showLiq && (
          <>
            <span
              aria-hidden
              className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-panel bg-down"
              style={{ left: pctX(-dist!), top: pctY(pnl(-dist!, L)) }}
            />
            <span
              className="num absolute translate-x-2 translate-y-0.5 text-[11px] font-semibold whitespace-nowrap text-down"
              style={{ left: pctX(-dist!), top: pctY(pnl(-dist!, L)) }}
            >
              Liq. {fmtUsd(liqPrice, { cents: false })}
            </span>
          </>
        )}
        {showFloor && (
          <span className="num absolute left-0.5 translate-y-1 text-[11px] font-semibold text-ink-3" style={{ top: pctY(-1) }}>
            −100%
          </span>
        )}

        <span
          aria-hidden
          className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-panel bg-ink shadow-dot"
          style={{ left: pctX(hover), top: pctY(hoverPnl) }}
        />
        <div
          className="pointer-events-none absolute flex -translate-x-1/2 items-center gap-1.5 rounded-[10px] border border-line-strong bg-chip px-2.5 py-1.5 text-xs whitespace-nowrap"
          style={{ left: `clamp(96px, ${pctX(hover)}, calc(100% - 96px))`, top: sy(hoverPnl) < 48 ? `calc(${pctY(hoverPnl)} + 14px)` : `calc(${pctY(hoverPnl)} - 44px)` }}
        >
          <span className="num font-medium text-ink-2">
            {symbol} {fmtPrice(price * (1 + hover))}
          </span>
          <span className="num font-medium text-ink-3">
            {hover >= 0 ? "+" : "−"}
            {Math.abs(Math.round(hover * 100))}%
          </span>
          <span className={cn("num font-bold", usd >= 0 ? "text-up" : "text-down")}>
            {usd >= 0 ? "+" : "−"}
            {fmtUsd(Math.abs(usd), { cents: false })}
          </span>
        </div>
      </div>
      <div aria-hidden className="relative mt-2.5 h-4 text-[11px] font-medium">
        <span className="num absolute left-0 text-ink-3">{fmtUsd(price * (1 + X0), { cents: false })}</span>
        <span className="num absolute -translate-x-1/2 font-semibold text-ink-2" style={{ left: pctX(0) }}>
          {fmtUsd(price, { cents: false })}
        </span>
        <span className="num absolute right-0 text-ink-3">{fmtUsd(price * (1 + X1), { cents: false })}</span>
      </div>
    </div>
  );
}
