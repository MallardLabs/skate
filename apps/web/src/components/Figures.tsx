import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";

/**
 * App v2's two number layouts. `Figure`: a label over a number, three to a row under the slider ("Liquidation",
 * "Cost a year", "Health"). `HairRow`: label left, number right, rows split by hairlines (panels, the review, Manage).
 * A grey `sub` beside the number carries its context ("−13%", "of 77%").
 */
export function Figure({ k, sub, tone, children }: { k: ReactNode; sub?: ReactNode; tone?: "up" | "down"; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <dt className="text-[13px] font-medium text-ink-2">{k}</dt>
      <dd className={cn("num truncate text-[15px] font-semibold sm:text-[17px]", tone === "up" && "text-up", tone === "down" && "text-down")}>
        {children}
        {sub && <span className="ml-1 text-xs font-medium text-ink-3 sm:text-[13px]">{sub}</span>}
      </dd>
    </div>
  );
}

export function HairRow({
  k,
  sub,
  tone,
  size = "md",
  children,
}: {
  k: ReactNode;
  sub?: ReactNode;
  tone?: "up" | "down";
  size?: "md" | "lg";
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-baseline justify-between gap-3 border-b border-line last:border-b-0",
        size === "lg" ? "px-1 py-[13px] text-[15px]" : "py-2.5 text-sm",
      )}
    >
      <dt className="shrink-0 font-medium text-ink-2">{k}</dt>
      <dd className={cn("num min-w-0 text-right font-semibold", tone === "up" && "text-up", tone === "down" && "text-down")}>
        {children}
        {sub && <span className="ml-1.5 font-medium text-ink-3">{sub}</span>}
      </dd>
    </div>
  );
}

/** The card's Details row: opens the side panel, with the fees on the right. */
export function DetailsRow({ open, fees, onClick }: { open: boolean; fees: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      className="-mx-1 flex items-center justify-between rounded-xl px-2 pt-3.5 pb-2.5 text-sm font-medium text-ink-2 transition-colors hover:text-ink"
    >
      <span>{open ? "Hide details" : "Details"}</span>
      <span className="num flex items-center gap-1.5">
        Fees {fees}
        <ChevronRight width={16} height={16} aria-hidden className={cn("transition-transform duration-200", open && "rotate-180")} />
      </span>
    </button>
  );
}
