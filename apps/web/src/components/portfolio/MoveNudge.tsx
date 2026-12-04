import { marketKey, type MoveSuggestion, type SkateMarket } from "@skate/sdk";
import { ArrowRightLeft, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { nudgeText, useMoveNudge } from "../../lib/moveMarket";
import type { PositionView } from "../../lib/skate";

/**
 * The nudge's line, with the move one tap away: a market that's closing says where to go (it stays until the position
 * moves); a cheaper one says what it saves, in green, and can be dismissed.
 */
export function NudgeLine({
  nudge,
  from,
  onMove,
  onDismiss,
}: {
  nudge: Pick<MoveSuggestion, "reason" | "saving" | "to">;
  from: Pick<SkateMarket, "symbol">;
  onMove: () => void;
  onDismiss?: () => void;
}) {
  const closing = nudge.reason === "delisted";
  return (
    <div className="mt-3.5 flex items-center gap-3 rounded-2xl bg-raised px-3.5 py-2.5" role="status" onClick={(e) => e.stopPropagation()}>
      <ArrowRightLeft width={16} height={16} aria-hidden className={cn("shrink-0", closing ? "text-ink-2" : "text-up")} />
      <p className={cn("min-w-0 flex-1 truncate text-[13px] font-semibold", !closing && "text-up")}>{nudgeText(nudge, from)}</p>
      <button
        type="button"
        onClick={onMove}
        className="hit-y pointer-coarse:relative h-7 shrink-0 rounded-full bg-ink px-3 text-xs font-semibold text-void transition-colors hover:bg-ink/90"
      >
        Move
      </button>
      {!closing && onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="-mr-1 flex size-7 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-chip hover:text-ink"
        >
          <X width={14} height={14} aria-hidden />
        </button>
      )}
    </div>
  );
}

/** A position's move nudge (useMoveNudge), opening the Move tab on the suggested market. */
export function MoveNudge({ view, onMove }: { view: PositionView; onMove: (key: string) => void }) {
  const { nudge, dismiss } = useMoveNudge(view);
  if (!nudge) return null;
  return <NudgeLine nudge={nudge} from={view.market} onMove={() => onMove(marketKey(nudge.to.market))} onDismiss={dismiss} />;
}
