import type { ActivityItem } from "@skate/sdk";
import { createFileRoute, Link } from "@tanstack/react-router";
import { CloudOff, History } from "lucide-react";
import { m } from "motion/react";
import { useMemo, useState } from "react";
import { ActivityRow, matchesFilter, type ActivityFilter } from "../components/activity/ActivityRow";
import { MainnetOnlyTestnet } from "../components/mainnet/MainnetViews";
import { GhostState, NetworkStateCard, stateAction, StateCard } from "../components/StateCard";
import { Skeleton } from "../components/ui";
import { priceAtFor, useActivity, useActivityPrices } from "../lib/activity";
import { cn } from "../lib/cn";
import { openConnect } from "../lib/connect";
import { useViewNetwork } from "../lib/network";
import { useNetwork } from "../lib/skate";
import { useTitle } from "../lib/useTitle";

export const Route = createFileRoute("/activity")({ component: ActivityPage });

/** Where the page's empty and gated states sit: the same height as on Portfolio. */
const PLACE = "mt-8 sm:mt-14";

const FILTERS: { value: ActivityFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "adjust", label: "Adjust" },
  { value: "close", label: "Close" },
];

const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const yearDayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

function dayLabel(ts: number | undefined, today: Date) {
  if (!ts) return "Earlier";
  const d = new Date(ts * 1000);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return (d.getFullYear() === today.getFullYear() ? dayFmt : yearDayFmt).format(d);
}

/** Mainnet is a read-only view; testnet is the full page. */
function ActivityPage() {
  return useViewNetwork() === "mainnet" ? <MainnetOnlyTestnet /> : <Activity />;
}

function Activity() {
  useTitle("Activity");
  const { status, isConnected } = useNetwork();
  const activity = useActivity();
  const prices = useActivityPrices(activity.data);
  const [filter, setFilter] = useState<ActivityFilter>("all");

  const days = useMemo(() => {
    if (!activity.data) return null;
    const today = new Date();
    const out: { label: string; items: ActivityItem[] }[] = [];
    for (const i of activity.data) {
      if (!matchesFilter(i, filter)) continue;
      const label = dayLabel(i.timestamp, today);
      const last = out.at(-1);
      if (last?.label === label) last.items.push(i);
      else out.push({ label, items: [i] });
    }
    return out;
  }, [activity.data, filter]);

  const hasAny = (activity.data?.length ?? 0) > 0;
  // Pills while loading (no layout jump) and once there's something to filter.
  const showPills = isConnected && status.kind === "ok" && !(activity.isError && !activity.data) && (!activity.data || hasAny);

  return (
    <div className="mx-auto w-full max-w-[680px] pt-2 sm:pt-4">
      <h1 className="sr-only">Activity</h1>
      {showPills && <FilterPills value={filter} onChange={setFilter} />}

      <div className={cn(showPills && "mt-5")}>
        {!isConnected ? (
          <GhostState
            kind="activity"
            title="Connect to see your activity"
            body="Opens, adjustments, closes and liquidations."
            action={
              <button type="button" onClick={openConnect} className={stateAction()}>
                Connect wallet
              </button>
            }
            className={PLACE}
          />
        ) : status.kind !== "ok" ? (
          <NetworkStateCard status={status} className={PLACE} />
        ) : activity.isError && !activity.data ? (
          <StateCard
            icon={CloudOff}
            title="Couldn't load your activity"
            body="The RPC didn't answer."
            action={
              <button type="button" onClick={() => void activity.refetch()} className={stateAction("secondary")}>
                Try again
              </button>
            }
            className={PLACE}
          />
        ) : !days ? (
          <LoadingList />
        ) : !hasAny ? (
          <StateCard
            icon={History}
            title="No activity yet"
            body="Your opens and closes will show here."
            action={
              <Link to="/" className={stateAction()}>
                Open a long
              </Link>
            }
            className={PLACE}
          />
        ) : days.length === 0 ? (
          <StateCard
            icon={History}
            title={`No ${filter === "open" ? "opens" : filter === "adjust" ? "adjustments" : "closes"} yet`}
            body="Nothing matches this filter."
            action={
              <button type="button" onClick={() => setFilter("all")} className={stateAction("secondary")}>
                Show all
              </button>
            }
          />
        ) : (
          // Keyed by filter so the rows stagger in again when it changes.
          <div key={filter} className="flex flex-col gap-5">
            {days.map((day, d) => (
              <section key={day.label} aria-labelledby={`day-${d}`}>
                <h2 id={`day-${d}`} className="px-1 pt-2 text-[13px] font-medium text-ink-3">
                  {day.label}
                </h2>
                <ul className="mt-2 divide-y divide-line rounded-[24px] border border-line bg-panel px-1.5 py-1 shadow-card">
                  {day.items.map((i, k) => (
                    <ActivityRow
                      key={`${i.txHash}:${i.market?.id ?? "auth"}`}
                      item={i}
                      chainId={status.chainId}
                      index={k}
                      priceAt={priceAtFor(prices, i)}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function FilterPills({ value, onChange }: { value: ActivityFilter; onChange: (f: ActivityFilter) => void }) {
  return (
    <div role="radiogroup" aria-label="Filter activity" className="flex w-fit items-center gap-1 rounded-full bg-raised p-[3px]">
      {FILTERS.map((f) => {
        const active = f.value === value;
        return (
          <button
            key={f.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(f.value)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
              e.preventDefault();
              const i = FILTERS.findIndex((x) => x.value === value);
              const next = FILTERS[(i + (e.key === "ArrowRight" ? 1 : FILTERS.length - 1)) % FILTERS.length]!;
              onChange(next.value);
              (e.currentTarget.parentElement?.children[FILTERS.indexOf(next)] as HTMLElement | undefined)?.focus();
            }}
            tabIndex={active ? 0 : -1}
            className={cn(
              "relative h-[31px] rounded-full px-3.5 text-[13px] font-semibold transition-colors",
              active ? "text-ink" : "text-ink-2 hover:text-ink",
            )}
          >
            {active && (
              <m.span
                layoutId="activity-filter"
                className="absolute inset-0 rounded-full bg-chip"
                transition={{ type: "spring", stiffness: 500, damping: 40 }}
              />
            )}
            <span className="relative">{f.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function LoadingList() {
  return (
    <div role="status" className="flex flex-col gap-5">
      <span className="sr-only">Loading activity</span>
      {[3, 2].map((n, d) => (
        <div key={d}>
          <Skeleton className="ml-1 h-3.5 w-12" />
          <div className="mt-2 rounded-[22px] border border-line bg-panel p-1.5">
            {Array.from({ length: n }, (_, i) => (
              <div key={i} className="flex items-center gap-3.5 px-3.5 py-3">
                <Skeleton className="size-10 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-36" />
                  <Skeleton className="h-3 w-24" />
                </div>
                <Skeleton className="h-3.5 w-12" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
