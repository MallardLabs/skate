import { useId, useState } from "react";
import { cn } from "../lib/cn";

const THUMB = 30;

/**
 * The leverage track. The selectable range ends at the recommended cap; the stretch from there to Morpho's hard max
 * is drawn as hatched "thin ice" so the liquidation boundary is visible but unreachable.
 */
export function LeverageSlider({
  value,
  onChange,
  min,
  max,
  hardMax,
  label = "Leverage",
  valueText,
  marker,
  disabled,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  /** Highest selectable leverage (the SDK's recommendedMax). */
  max: number;
  /** Morpho's liquidation-LTV leverage. */
  hardMax: number;
  label?: string;
  /** Screen-reader description of the current value, e.g. liquidation distance. */
  valueText?: string;
  /** Optional marker, e.g. the position's current leverage. */
  marker?: { value: number; label: string };
  disabled?: boolean;
}) {
  const id = useId();
  const span = hardMax - min;
  const pct = (v: number) => ((Math.min(Math.max(v, min), hardMax) - min) / span) * 100;
  const capPct = pct(max);
  const valPct = pct(value);
  const ticks: number[] = [];
  for (let t = Math.ceil(min + 0.15); t < hardMax - 0.15; t++) ticks.push(t);
  const presets = [1.5, 2, 3, 4, 5].filter((p) => p >= min && p <= max + 1e-9);

  // Free-typed text while the field is focused; otherwise the field mirrors `value`.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const n = Number(draft.replace(/[^\d.]/g, ""));
    if (Number.isFinite(n) && n > 0) onChange(Math.min(Math.max(n, min), max));
    setDraft(null);
  };

  return (
    <div className={cn(disabled && "pointer-events-none opacity-60")}>
      <div className="flex items-end justify-between gap-3">
        <label htmlFor={id} className="text-sm font-medium text-ink-2">
          {label}
        </label>
        <div className="flex items-baseline gap-1">
          <input
            aria-label={`${label} multiple`}
            inputMode="decimal"
            value={draft ?? value.toFixed(2)}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => e.key === "Enter" && commit()}
            className="num w-[4.5ch] rounded-md bg-transparent text-right text-3xl font-semibold text-ink hover:bg-sunk focus:bg-sunk"
          />
          <span className="text-2xl font-semibold text-ink-3" aria-hidden>
            ×
          </span>
        </div>
      </div>

      <div className="relative mt-2" style={{ paddingInline: THUMB / 2 }}>
        <div className="relative h-11">
          {/* track */}
          <div className="absolute inset-x-0 top-1/2 h-2.5 -translate-y-1/2 overflow-hidden rounded-full bg-sunk">
            <div className="absolute inset-y-0 left-0 bg-blue" style={{ width: `${valPct}%` }} />
            <div
              className="hatch absolute inset-y-0 right-0 bg-red-wash"
              style={{ left: `${capPct}%` }}
              aria-hidden
            />
          </div>
          {marker && (
            <div
              aria-hidden
              className="absolute top-1 bottom-1 w-0.5 -translate-x-1/2 rounded bg-ink-2"
              style={{ left: `${pct(marker.value)}%` }}
              title={marker.label}
            />
          )}
          <input
            id={id}
            type="range"
            className="lev-range absolute top-0"
            style={{ left: -THUMB / 2, width: `calc(${capPct}% + ${THUMB}px)` }}
            min={min}
            max={max}
            step={0.05}
            value={Math.min(Math.max(value, min), max)}
            aria-valuetext={valueText ?? `${value.toFixed(2)} times`}
            onChange={(e) => onChange(Number(e.target.value))}
            disabled={disabled}
          />
        </div>

        {/* scale */}
        <div className="relative h-5 text-xs text-ink-3" aria-hidden>
          <span className="num absolute left-0 -translate-x-1/2">{min.toFixed(1)}×</span>
          {ticks.map((t) => (
            <span key={t} className="num absolute -translate-x-1/2" style={{ left: `${pct(t)}%` }}>
              {t}×
            </span>
          ))}
          <span className="num absolute right-0 translate-x-1/2 text-red">{hardMax.toFixed(1)}×</span>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap gap-1.5">
          {presets.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => onChange(p)}
              aria-pressed={Math.abs(value - p) < 0.005}
              className={cn(
                "num h-7 rounded-full border px-2.5 text-xs",
                Math.abs(value - p) < 0.005
                  ? "border-ink bg-ink text-ice"
                  : "border-line text-ink-2 hover:border-line-strong hover:text-ink",
              )}
            >
              {p}×
            </button>
          ))}
        </div>
        <p className="flex items-center gap-1.5 text-xs text-ink-3">
          <span aria-hidden className="hatch inline-block h-2.5 w-5 rounded-sm bg-red-wash" />
          Thin ice: above {max.toFixed(2)}× is too close to liquidation at {hardMax.toFixed(2)}×
        </p>
      </div>
    </div>
  );
}
