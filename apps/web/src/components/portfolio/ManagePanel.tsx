import type { PositionMetrics } from "@skate/sdk";
import { useCallback, useState } from "react";
import type { Hash } from "viem";
import { cn } from "../../lib/cn";
import type { PositionView } from "../../lib/skate";
import { FrozenPriceNotice } from "../MarketNotices";
import { Segmented } from "../ui";
import { SLOT } from "./actions";
import { AddTab, CloseTab, LeverageTab } from "./ManageTabs";

export type ManageTab = "leverage" | "add" | "close";

const TABS = [
  { value: "leverage", label: "Leverage" },
  { value: "add", label: "Add" },
  { value: "close", label: "Close" },
] as const;

/**
 * The expanded part of a position row: Leverage / Add / Close on the left, payoff and before → after on the right.
 * All slider and input state lives in the active tab, so dragging re-renders this panel only.
 */
export function ManagePanel({
  view,
  metrics,
  tab,
  onTab,
  onBusy,
  onClosed,
  onShare,
}: {
  view: PositionView;
  metrics: PositionMetrics;
  tab: ManageTab;
  onTab: (t: ManageTab) => void;
  onBusy: (busy: boolean) => void;
  onClosed: (hash: Hash, chainId: number) => void;
  onShare: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const reportBusy = useCallback(
    (b: boolean) => {
      setBusy(b);
      onBusy(b);
    },
    [onBusy],
  );
  const props = { view, metrics, onBusy: reportBusy, onShare };

  return (
    <div>
      <FrozenPriceNotice snap={view.snap} mode="manage" className="mb-5" />
      <div className="grid grid-cols-1 gap-y-[18px] md:grid-cols-[300px_minmax(0,1fr)] md:grid-rows-[auto_1fr_auto] md:gap-x-8">
        {/* Locked while a transaction runs, so its progress can't be unmounted. */}
        <div className={cn(SLOT.tabs, busy && "opacity-50")} inert={busy}>
          <Segmented label={`Manage ${view.market.symbol}`} value={tab} onChange={onTab} options={TABS} />
        </div>
        {tab === "leverage" ? (
          <LeverageTab key="leverage" {...props} />
        ) : tab === "add" ? (
          <AddTab key="add" {...props} />
        ) : (
          <CloseTab key="close" {...props} onClosed={onClosed} />
        )}
      </div>
    </div>
  );
}
