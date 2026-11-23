import { marketLabel, moveTargets, type PositionMetrics } from "@skate/sdk";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ArrowRightLeft, Info } from "lucide-react";
import { useCallback, useState } from "react";
import type { Hash } from "viem";
import { cn } from "../../lib/cn";
import { moveSourceOf, useMoveAccount } from "../../lib/moveMarket";
import { canAdd, exitsHere, placeOf, trimsFactory, trimsOn, useNetwork, useTrimState, withOwnTrims, type PositionView } from "../../lib/skate";
import { FeeRiseNotice, FrozenPriceNotice, HolderFeeRiseNotice } from "../MarketNotices";
import { Notice, Segmented } from "../ui";
import { SLOT } from "./actions";
import { AddTab, CloseTab, LeverageTab } from "./ManageTabs";
import { MoveTab } from "./MoveTab";
import { TrimsControl, trimsApply } from "./TrimsControl";

export type ManageTab = "leverage" | "add" | "close" | "move";

const TABS = [
  { value: "leverage", label: "Leverage" },
  { value: "add", label: "Add" },
  { value: "close", label: "Close" },
  { value: "move", label: "Move" },
] as const;

/**
 * The expanded part of a position row: Leverage / Add / Close on the left, payoff and before → after on the right.
 * All slider and input state lives in the active tab, so dragging re-renders this panel only. Only the current
 * account's position takes more: another holder's reduces and closes where it is, and moves first to grow. With a v12
 * account, Move takes the whole position to another market on the same collateral (the account's own, the wallet's or
 * the old account's).
 */
export function ManagePanel({
  view,
  metrics,
  tab,
  onTab,
  onBusy,
  onClosed,
  onShare,
  moveTo,
  onMoved,
}: {
  view: PositionView;
  metrics: PositionMetrics;
  tab: ManageTab;
  onTab: (t: ManageTab) => void;
  onBusy: (busy: boolean) => void;
  onClosed: (hash: Hash, chainId: number) => void;
  onShare: () => void;
  /** The market key the Move tab starts on (a nudge's target). */
  moveTo?: string | null;
  /** The move landed: the new market's key. */
  onMoved?: (key: string) => void;
}) {
  const { deployment } = useNetwork();
  const moveAccount = useMoveAccount();
  // Moving to another market: only through a v12 account, and only where another market takes this collateral.
  const source = moveSourceOf(view, moveAccount);
  const movable = !!source && !!deployment && moveTargets(deployment, view.market).length > 0;
  const [busy, setBusy] = useState(false);
  const reportBusy = useCallback(
    (b: boolean) => {
      setBusy(b);
      onBusy(b);
    },
    [onBusy],
  );
  // Where trims start shows only where they act: the account's trimmer is the market's pinned one (an older account's
  // own factory's), and not off. The line shown is that contract's.
  const account = view.holder.kind === "account" && view.holder.deployed ? view.holder.address : undefined;
  const trimState = useTrimState(account, view.market, trimsApply(view), trimsFactory(view));
  const trims = trimsApply(view) && (account ? trimsOn(trimState.data, view.snap) : true);
  const props = { view: withOwnTrims(view, trimState.data), metrics, trims, onBusy: reportBusy, onShare };
  if (!exitsHere(view)) return <NothingHere view={view} />;
  const grows = canAdd(view);
  const shown = (tab === "add" && !grows) || (tab === "move" && !movable) ? "leverage" : tab;
  const options = TABS.filter((t) => (t.value !== "add" || grows) && (t.value !== "move" || movable));

  return (
    <div>
      <FrozenPriceNotice snap={view.snap} mode="manage" className="mb-5" />
      {grows ? (
        <FeeRiseNotice snap={view.snap} className="mb-5" />
      ) : (
        <>
          <MoveFirst view={view} />
          <HolderFeeRiseNotice view={view} className="mb-5" />
        </>
      )}
      <div className="grid grid-cols-1 gap-y-[18px] md:grid-cols-[300px_minmax(0,1fr)] md:grid-rows-[auto_1fr_auto] md:gap-x-8">
        {/* Locked while a transaction runs, so its progress can't be unmounted. */}
        <div className={cn(SLOT.tabs, busy && "opacity-50")} inert={busy}>
          <Segmented
            label={`Manage ${marketLabel(view.market)}`}
            value={shown}
            onChange={onTab}
            options={options}
          />
        </div>
        {shown === "leverage" ? (
          <LeverageTab key="leverage" {...props} />
        ) : shown === "add" ? (
          <AddTab key="add" {...props} />
        ) : shown === "move" && source && moveAccount ? (
          <MoveTab
            key={`move:${moveTo ?? ""}`}
            view={props.view}
            metrics={metrics}
            source={source}
            account={moveAccount}
            initialTarget={moveTo}
            onBusy={reportBusy}
            onMoved={onMoved}
          />
        ) : (
          <CloseTab key="close" {...props} onClosed={onClosed} />
        )}
      </div>
      <div className={cn(busy && "opacity-50")} inert={busy}>
        <TrimsControl view={view} className="mt-5 border-t border-line pt-4" />
      </div>
    </div>
  );
}

/** Another holder's position: it reduces and closes here, and goes to the skate9 account to take more. */
function MoveFirst({ view }: { view: PositionView }) {
  const movable = view.role === "wallet" || view.role === "previous";
  return (
    <Notice
      icon={ArrowRightLeft}
      lead={movable ? "Move this position first" : `Held by ${placeOf(view.role)}`}
      body={movable ? "Adding goes to your skate9 account. Reducing and closing work here." : "It can't take more. Reducing and closing work here."}
      className="mb-5"
    />
  );
}

/**
 * A position the app can't act on: in an account before v7, or someone's deposit to an old account address that was
 * never deployed. The exit page shows the calls to make from the wallet.
 */
function NothingHere({ view }: { view: PositionView }) {
  const deployed = view.holder.kind === "account" && view.holder.deployed;
  return (
    <Notice
      icon={Info}
      lead={`Held by ${placeOf(view.role)}`}
      body={deployed ? "The app can't manage this version. Exit from your wallet." : "Sent to an account you never set up. Nothing to manage here."}
      trail={
        deployed ? (
          <Link to="/docs/advanced" hash="accounts" className="flex items-center gap-1 text-[13px] leading-snug font-semibold text-ink hover:underline">
            How
            <ArrowRight width={14} height={14} aria-hidden className="text-ink-2" />
          </Link>
        ) : undefined
      }
    />
  );
}
