import { Layers } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { clock, useCancelOrder, useNowS, useOrderFor, type IslandOrder } from "../../lib/orders";

/** A position with a chunk order still filling: what it's doing, when the next chunk lands, and Cancel. */
export function OrderStrip({ marketKey }: { marketKey: string }) {
  const o = useOrderFor(marketKey);
  return (
    <AnimatePresence initial={false}>
      {o && (
        <m.div
          key="strip"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
          className="overflow-hidden"
        >
          <Strip o={o} />
        </m.div>
      )}
    </AnimatePresence>
  );
}

function Strip({ o }: { o: IslandOrder }) {
  const now = useNowS();
  const { state, cancel } = useCancelOrder(o);
  const title = o.lev ? `Increasing to ${Number(o.lev.toFixed(2))}× in chunks` : "Filling in chunks";
  const next = o.status === "paused" ? (o.why ?? "Paused") : `Next in ${clock(Math.max(0, (o.nextAt ?? now) - now))}`;
  return (
    <div className="mt-3 flex items-center gap-3 rounded-[14px] bg-raised px-3.5 py-[11px] sm:ml-12" onClick={(e) => e.stopPropagation()}>
      <Layers width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold">{title}</p>
        <p className="num mt-0.5 text-xs font-medium text-ink-3">
          {o.filled} of {o.total} <span className="ml-2">{next}</span>
        </p>
      </div>
      <button
        type="button"
        onClick={() => void cancel()}
        disabled={state === "wallet" || state === "pending"}
        className="hit-y pointer-coarse:relative h-7 shrink-0 rounded-full border border-line-strong px-3 text-xs font-semibold transition-colors hover:bg-chip disabled:opacity-60"
      >
        {state === "wallet" ? "Confirm" : state === "pending" ? "Cancelling…" : "Cancel"}
      </button>
    </div>
  );
}
