import { VENUES, loopCost, perpCost, type Venue, type VenueFunding } from "@skate/sdk";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { compareVenues, HOLD_OPTIONS, type FeeMap, type VenueRow } from "../lib/compare";
import { fmtDays, fmtLev, fmtPct, fmtUsd } from "../lib/format";
import { isFixture } from "../lib/funding";
import { ChevronIcon, ExternalIcon } from "./icons";
import { Notice, Panel, Segmented, Skeleton } from "./ui";

export function FundingUnavailable({ compact, className }: { compact?: boolean; className?: string }) {
  if (compact)
    return (
      <p className={cn("inline-flex items-center gap-2 rounded-full bg-sunk px-3 py-1 text-xs text-ink-2", className)} role="status">
        <span aria-hidden className="size-1.5 rounded-full border border-ink-3" />
        Perp funding feed unavailable
      </p>
    );
  return (
    <Notice tone="info" className={className} title="Perp funding feed unavailable">
      Live funding couldn't be loaded, so perp comparisons are hidden for now. Everything else on Skate works as normal.
    </Notice>
  );
}

export function HoldPicker({ value, onChange, className }: { value: number; onChange: (d: number) => void; className?: string }) {
  return (
    <Segmented
      label="Holding period"
      size="sm"
      value={value}
      onChange={onChange}
      options={HOLD_OPTIONS.map((o) => ({ value: o.days, label: o.label }))}
      className={className}
    />
  );
}

const holdLabel = (d: number) => (d === 1 ? "1 day" : d === 365 ? "1 year" : `${d} days`);

export interface PerpPanelProps {
  symbol: string;
  rows: VenueFunding[] | undefined;
  fundingState: "loading" | "error" | "ok";
  equityUsd: number;
  equityIsExample?: boolean;
  leverage: number;
  holdDays: number;
  onHoldDays: (d: number) => void;
  borrowApr: number | null;
  swapCostBps: number;
  fees: FeeMap;
  onFees: (f: FeeMap) => void;
  className?: string;
  /** Hide the holding-period control when the page already has one. */
  hideHoldPicker?: boolean;
}

/** Skate vs each perp venue for one holding period: funding, cost on each side, break-even. */
export function PerpPanel(p: PerpPanelProps) {
  const headingId = useId();
  const result =
    p.borrowApr === null
      ? null
      : compareVenues(p.rows ?? [], {
          equityUsd: p.equityUsd,
          leverage: p.leverage,
          holdDays: p.holdDays,
          borrowApr: p.borrowApr,
          swapCostBps: p.swapCostBps,
          fees: p.fees,
        });
  const rateCol = p.holdDays <= 2 ? "now" : p.holdDays <= 14 ? "7d" : "30d";

  return (
    <Panel className={cn("p-5 sm:p-6", p.className)} aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={headingId} className="text-lg font-bold wide">
          Skate vs perps
        </h2>
        {!p.hideHoldPicker && <HoldPicker value={p.holdDays} onChange={p.onHoldDays} />}
      </div>
      <p className="mt-1 text-sm text-ink-2 text-pretty">
        {fmtLev(p.leverage)} long on {fmtUsd(p.equityUsd)}
        {p.equityIsExample ? " (example amount)" : ""}, held for {holdLabel(p.holdDays)}.
      </p>

      <div className="mt-4 grid grid-cols-2 gap-3">
        <div className="rounded-control bg-blue-wash p-3.5">
          <p className="text-xs text-ink-2">Skate total cost</p>
          <p className="num mt-1 text-xl font-semibold text-blue">{result ? fmtUsd(result.loop.total, { cents: true }) : "—"}</p>
          <p className="num mt-0.5 text-xs text-ink-2">
            {result ? `${fmtPct(result.loop.annualizedOnEquity, 1)} a year on equity` : "Needs a live borrow rate"}
          </p>
        </div>
        <div className="rounded-control bg-sunk p-3.5">
          <p className="text-xs text-ink-2">Skate wins when funding is above</p>
          <p className="num mt-1 text-xl font-semibold">{result ? fmtPct(result.breakEvenApr) : "—"}</p>
          <p className="mt-0.5 text-xs text-ink-2">a year, ignoring fees</p>
        </div>
      </div>

      {p.fundingState === "error" ? (
        <FundingUnavailable className="mt-4" />
      ) : (
        <div className="mt-5">
          <div aria-hidden className="hidden grid-cols-[minmax(0,1.1fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.15fr)] gap-3 pb-2 text-xs text-ink-3 sm:grid">
            <span>Venue</span>
            <span className="text-right">Funding (now, 7d, 30d)</span>
            <span className="text-right">Perp cost</span>
            <span className="text-right">Difference</span>
          </div>
          <ul className="divide-y divide-line border-y border-line">
            {p.fundingState === "loading" || !result
              ? Array.from({ length: 5 }, (_, i) => (
                  <li key={i} className="flex items-center justify-between gap-3 py-3.5">
                    <Skeleton className="h-4 w-24" />
                    <Skeleton className="h-4 w-32" />
                  </li>
                ))
              : result.venues.map((v) => <VenueLine key={v.funding.venue} v={v} rateCol={rateCol} />)}
            {p.fundingState === "ok" && result && result.venues.length === 0 && (
              <li className="py-4 text-sm text-ink-2">No perp venue lists {p.symbol} right now.</li>
            )}
          </ul>
          <p className="mt-2 text-xs text-ink-3 text-pretty">
            Bold rate is the one used: live for 1 day, 7-day average up to 2 weeks, 30-day average beyond. Positive funding
            means longs pay.{isFixture ? " Sample rates in this dev build." : ""}
          </p>
        </div>
      )}

      <FeeEditor fees={p.fees} onFees={p.onFees} swapCostBps={p.swapCostBps} rows={p.rows} />
    </Panel>
  );
}

function VenueLine({ v, rateCol }: { v: VenueRow; rateCol: "now" | "7d" | "30d" }) {
  const f = v.funding;
  const rate = (val: number | null, col: "now" | "7d" | "30d") => (
    <span className={cn("num", col === rateCol ? "font-semibold text-ink" : "text-ink-3")}>
      <span className="text-[11px] font-normal text-ink-3 sm:sr-only">{col} </span>
      {col === rateCol && <span className="sr-only">(used) </span>}
      {fmtPct(val, 1)}
    </span>
  );
  const be =
    v.breakEvenDays === null
      ? "Perp stays cheaper at this rate"
      : v.breakEvenDays === 0
        ? "Skate cheaper from day one"
        : `Skate cheaper after ${fmtDays(v.breakEvenDays)}`;
  return (
    <li className="grid grid-cols-2 gap-x-3 gap-y-1.5 py-3.5 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.15fr)] sm:items-center">
      <div className="min-w-0">
        <a
          href={f.marketUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex items-center gap-1 text-sm font-semibold hover:text-blue"
        >
          {v.name}
          <ExternalIcon className="text-ink-3" />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        <p className="truncate text-xs text-ink-3">{f.symbol}</p>
      </div>
      <p className="flex justify-end gap-2.5 text-[13px] sm:gap-3" aria-label={`${v.name} funding`}>
        {rate(f.currentApr, "now")}
        {rate(f.apr7d, "7d")}
        {rate(f.apr30d, "30d")}
      </p>
      <p className="num text-sm sm:text-right">
        <span className="text-xs text-ink-3 sm:hidden">Perp cost </span>
        {v.perp ? fmtUsd(v.perp.total, { cents: true }) : "—"}
      </p>
      <div className="text-right">
        {v.savings === null ? (
          <span className="text-sm text-ink-3">—</span>
        ) : (
          <>
            <p className="text-[11px] text-ink-3">{v.savings >= 0 ? "Skate saves" : "Perp cheaper by"}</p>
            <p className={cn("num text-sm font-semibold", v.savings >= 0 ? "text-blue" : "text-amber")}>
              {fmtUsd(Math.abs(v.savings), { cents: true })}
            </p>
          </>
        )}
      </div>
      <p className="col-span-2 text-xs text-ink-3 sm:col-span-4">
        {be}
        {f.error ? `. Live rate unavailable: ${f.error}` : ""}
        {f.notes?.length && !isFixture ? `. ${f.notes.join(". ")}` : ""}
      </p>
    </li>
  );
}

function FeeEditor({
  fees,
  onFees,
  swapCostBps,
  rows,
}: {
  fees: FeeMap;
  onFees: (f: FeeMap) => void;
  swapCostBps: number;
  rows: VenueFunding[] | undefined;
}) {
  const [open, setOpen] = useState(false);
  const venues = (rows?.length ? rows.map((r) => r.venue) : (Object.keys(VENUES) as Venue[])).filter(
    (v, i, a) => a.indexOf(v) === i,
  );
  const panelId = useId();
  return (
    <div className="mt-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between rounded-control py-1.5 text-left text-sm font-medium text-ink-2 hover:text-ink"
      >
        Fee assumptions
        <ChevronIcon className={cn("transition-transform duration-150", open && "rotate-180")} />
      </button>
      <div id={panelId} hidden={!open} className="pt-2">
        <p className="text-xs text-ink-3 text-pretty">
          Taker fees per side at each venue's base tier. They're assumptions: check the venue's fee page and edit to
          match your tier. Perp fees apply to the full position on entry and exit. Skate's swap fee ({(swapCostBps / 100).toFixed(2)}% a
          side) applies only to the borrowed part.
        </p>
        <ul className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {venues.map((v) => (
            <li key={v} className="flex items-center justify-between gap-3 rounded-control bg-sunk px-3 py-2">
              <label htmlFor={`${panelId}-${v}`} className="min-w-0 text-sm">
                <span className="font-medium">{VENUES[v]?.name ?? v}</span>
                <span className="block truncate text-xs text-ink-3" title={VENUES[v]?.feeNote}>
                  {VENUES[v]?.feeNote}
                </span>
              </label>
              <span className="flex items-center gap-1">
                <input
                  id={`${panelId}-${v}`}
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={100}
                  step={0.5}
                  value={fees[v]}
                  onChange={(e) => onFees({ ...fees, [v]: Math.max(0, Number(e.target.value) || 0) })}
                  className="num w-16 rounded-md border border-line bg-sheet px-2 py-1 text-right text-sm"
                />
                <span className="text-xs text-ink-3">bps</span>
              </span>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="mt-2 text-xs font-medium text-blue hover:underline"
          onClick={() =>
            onFees(Object.fromEntries(Object.entries(VENUES).map(([k, x]) => [k, x.takerFeeBps])) as FeeMap)
          }
        >
          Reset to defaults
        </button>
      </div>
    </div>
  );
}

/* ---------- Cumulative cost chart ---------- */

export function CostChart({
  equityUsd,
  leverage,
  holdDays,
  borrowApr,
  swapCostBps,
  best,
  worst,
  fees,
}: {
  equityUsd: number;
  leverage: number;
  holdDays: number;
  borrowApr: number;
  swapCostBps: number;
  best: VenueRow | null;
  worst: VenueRow | null;
  fees: FeeMap;
}) {
  // Draw at the container's real pixel width so labels stay legible on phones.
  const ref = useRef<HTMLElement>(null);
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e!.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = W < 480 ? 220 : 260;
  const endLabel = (label: string, v: number) => `${label} ${fmtUsd(v, { cents: false, compact: true })}`;
  const loopAt = (t: number) => loopCost({ equityUsd, leverage, holdDays: t, borrowApr, swapCostBps }).total;
  const perpAt = (v: VenueRow, t: number) =>
    perpCost({ equityUsd, leverage, holdDays: t, fundingApr: v.rate ?? 0, takerFeeBps: fees[v.funding.venue] ?? 0 }).total;

  type Series = { key: string; label: string; at: (t: number) => number; cls: string; dash?: string; width: number };
  const series: Series[] = [{ key: "skate", label: "Skate", at: loopAt, cls: "stroke-blue", width: 3 }];
  if (best) series.push({ key: "best", label: best.name, at: (t) => perpAt(best, t), cls: "stroke-ink-2", width: 1.75 });
  if (worst && worst !== best)
    series.push({ key: "worst", label: worst.name, at: (t) => perpAt(worst, t), cls: "stroke-ink-3", dash: "5 5", width: 1.75 });

  // Right gutter sized to the longest end label (~6.6px per character at 12px).
  const longest = Math.max(...series.map((s) => endLabel(s.label, s.at(holdDays)).length));
  const pad = { l: 46, r: Math.min(Math.round(longest * 6.6) + 14, W * 0.45), t: 16, b: 28 };
  const yMax = Math.max(...series.flatMap((s) => [s.at(0), s.at(holdDays)]), 1) * 1.08;
  const x = (t: number) => pad.l + (t / holdDays) * (W - pad.l - pad.r);
  const y = (v: number) => H - pad.b - (v / yMax) * (H - pad.t - pad.b);
  const yTicks = niceTicks(yMax, 4);
  const xTicks = [0, holdDays / 2, holdDays];

  // Where Skate overtakes the cheapest perp (both lines are linear in t).
  let cross: { t: number; v: number } | null = null;
  if (best) {
    const a0 = loopAt(0), a1 = loopAt(holdDays), b0 = perpAt(best, 0), b1 = perpAt(best, holdDays);
    const d0 = a0 - b0, d1 = a1 - b1;
    if (d0 > 0 && d1 < 0) {
      const t = (d0 / (d0 - d1)) * holdDays;
      cross = { t, v: loopAt(t) };
    }
  }

  // Keep end labels from colliding.
  const ends = series.map((s) => ({ s, y: y(s.at(holdDays)) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i]!.y - ends[i - 1]!.y < 16) ends[i]!.y = ends[i - 1]!.y + 16;

  const desc = series.map((s) => `${s.label} ${fmtUsd(s.at(holdDays), { cents: true })}`).join(", ");
  return (
    <figure ref={ref}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block h-auto max-w-full" role="img" aria-label={`Cumulative cost over ${holdLabel(holdDays)}: ${desc}`}>
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} className="stroke-line" strokeDasharray={v === 0 ? undefined : "2 4"} />
            <text x={pad.l - 8} y={y(v)} dy="0.32em" textAnchor="end" className="num fill-ink-3 text-[11px]">
              {fmtUsd(v, { cents: false, compact: true })}
            </text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={t} x={x(t)} y={H - 8} textAnchor={t === 0 ? "start" : t === holdDays ? "end" : "middle"} className="num fill-ink-3 text-[11px]">
            {t === 0 ? "Open" : `Day ${Math.round(t)}`}
          </text>
        ))}
        {series.map((s) => (
          <line
            key={s.key}
            x1={x(0)}
            y1={y(s.at(0))}
            x2={x(holdDays)}
            y2={y(s.at(holdDays))}
            className={s.cls}
            strokeWidth={s.width}
            strokeDasharray={s.dash}
            strokeLinecap="round"
          />
        ))}
        {cross && (
          <g>
            <circle cx={x(cross.t)} cy={y(cross.v)} r={5} className="fill-sheet stroke-blue" strokeWidth={2} />
            <text
              x={x(cross.t) + 8}
              y={y(cross.v) + 18 > H - pad.b - 4 ? y(cross.v) - 10 : y(cross.v) + 18}
              textAnchor="start"
              className="fill-ink-2 text-[11px]"
            >
              Break-even, day {cross.t < 10 ? cross.t.toFixed(1) : Math.round(cross.t)}
            </text>
          </g>
        )}
        {ends.map(({ s, y: ly }) => (
          <text key={s.key} x={W - pad.r + 8} y={ly} dy="0.32em" className={cn("text-[12px]", s.key === "skate" ? "fill-blue font-semibold" : "fill-ink-2")}>
            {s.label} <tspan className="num">{fmtUsd(s.at(holdDays), { cents: false, compact: true })}</tspan>
          </text>
        ))}
      </svg>
      <figcaption className="mt-1 text-xs text-ink-3">
        Cumulative cost including entry and exit fees. Solid grey is the cheapest perp, dashed is the most expensive.
      </figcaption>
    </figure>
  );
}

function niceTicks(max: number, count: number): number[] {
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) out.push(v);
  return out;
}
