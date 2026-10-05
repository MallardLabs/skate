import { cn } from "../lib/cn";
import { fmtPct } from "../lib/format";

export type RiskTone = "none" | "good" | "warn" | "danger";

/** Risk is named after ice thickness, measured as the price drop that would trigger liquidation. */
export function riskLevel(distance: number | null, healthFactor: number): { label: string; tone: RiskTone } {
  if (distance === null || !Number.isFinite(healthFactor)) return { label: "No debt", tone: "none" };
  if (healthFactor < 1) return { label: "Liquidatable", tone: "danger" };
  if (distance < 0.07) return { label: "Cracking", tone: "danger" };
  if (distance < 0.15) return { label: "Thin ice", tone: "warn" };
  if (distance < 0.3) return { label: "Firm", tone: "good" };
  return { label: "Solid ice", tone: "good" };
}

const SEGMENTS = 10;
const FULL_AT = 0.5;

export function HealthMeter({
  distance,
  healthFactor,
  className,
  size = "md",
}: {
  distance: number | null;
  healthFactor: number;
  className?: string;
  size?: "sm" | "md";
}) {
  const { label, tone } = riskLevel(distance, healthFactor);
  const liquidatable = label === "Liquidatable";
  // Past the liquidation price the bar would be empty; fill it red instead so the state reads at a glance.
  const filled = distance === null || liquidatable ? SEGMENTS : Math.max(0, Math.round((Math.min(distance, FULL_AT) / FULL_AT) * SEGMENTS));
  const color =
    tone === "danger" ? "bg-red" : tone === "warn" ? "bg-amber" : tone === "good" ? "bg-blue" : "bg-line-strong";
  return (
    <div className={cn("min-w-0", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <span
          className={cn(
            "font-semibold wide",
            size === "md" ? "text-[15px]" : "text-sm",
            tone === "danger" && "text-red",
            tone === "warn" && "text-amber",
            tone === "good" && "text-ink",
            tone === "none" && "text-ink-2",
          )}
        >
          {label}
        </span>
        <span className="num text-xs text-ink-3">
          {distance === null
            ? "No liquidation price"
            : liquidatable
              ? "Past the liquidation price"
              : `${fmtPct(Math.max(distance, 0), 1)} drop to liquidation`}
        </span>
      </div>
      <div
        role="meter"
        aria-label="Distance to liquidation"
        aria-valuemin={0}
        aria-valuemax={FULL_AT * 100}
        aria-valuenow={distance === null ? FULL_AT * 100 : Math.round(Math.min(Math.max(distance, 0), FULL_AT) * 1000) / 10}
        aria-valuetext={distance === null ? "No debt" : `${label}: ${fmtPct(distance, 1)} price drop to liquidation`}
        className={cn("mt-1.5 grid gap-0.5", size === "md" ? "h-2.5" : "h-2")}
        style={{ gridTemplateColumns: `repeat(${SEGMENTS}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: SEGMENTS }, (_, i) => (
          <span key={i} className={cn("rounded-[2px]", i < filled ? color : "bg-sunk")} />
        ))}
      </div>
    </div>
  );
}
