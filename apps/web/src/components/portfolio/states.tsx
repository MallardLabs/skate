import { Link } from "@tanstack/react-router";
import { ArrowUpRight, CircleCheck, Orbit, Wallet } from "lucide-react";
import type { Hash } from "viem";
import { openConnect } from "../../lib/connect";
import type { NetworkStatus } from "../../lib/skate";
import { explorerTxUrl } from "../../lib/wagmi";
import { NetworkStateCard, stateAction, StateCard } from "../StateCard";
import { ExternalLink, Notice, Skeleton } from "../ui";

/** The page's empty and gated states: the shared card, at the same height as on Activity. */
const PLACE = "mt-8 sm:mt-14";

export function ConnectCard() {
  return (
    <StateCard
      icon={Wallet}
      title="Connect to see your positions"
      body="Your longs and loops, with live P&L."
      action={
        <button type="button" className={stateAction()} onClick={openConnect}>
          Connect wallet
        </button>
      }
      className={PLACE}
    />
  );
}

export function NetworkCard({ status }: { status: Exclude<NetworkStatus, { kind: "ok" }> }) {
  return <NetworkStateCard status={status} className={PLACE} />;
}

export function EmptyCard() {
  return (
    <StateCard
      icon={Orbit}
      title="No positions yet"
      body="Open a long, or loop a dollar on Earn."
      action={
        <Link to="/" className={stateAction()}>
          Open a long
        </Link>
      }
      className={PLACE}
    />
  );
}

export function RowsSkeleton() {
  return (
    <ul aria-label="Loading positions" className="flex flex-col gap-3">
      {[0, 1, 2].map((i) => (
        <li key={i} className="flex items-center gap-4 rounded-[24px] border border-line bg-panel px-4 py-4 sm:px-5 sm:py-[18px]">
          <Skeleton className="size-10 shrink-0 rounded-full" />
          <div className="flex-1">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="mt-2 h-3 w-16" />
          </div>
          <Skeleton className="hidden h-9 w-24 sm:block" />
          <Skeleton className="hidden h-9 w-28 sm:block" />
          <Skeleton className="h-9 w-20 sm:hidden" />
          <Skeleton className="size-8 shrink-0 rounded-full" />
        </li>
      ))}
    </ul>
  );
}

export function ClosedNotice({ symbol, hash, chainId, className }: { symbol: string; hash?: Hash; chainId: number; className?: string }) {
  const url = hash ? explorerTxUrl(chainId, hash) : null;
  return (
    <Notice
      icon={CircleCheck}
      lead={`${symbol} position closed`}
      className={className}
      trail={
        url ? (
          <ExternalLink href={url} className="text-[13px] font-semibold text-ink-2">
            View
            <ArrowUpRight width={14} height={14} aria-hidden />
          </ExternalLink>
        ) : undefined
      }
    />
  );
}
