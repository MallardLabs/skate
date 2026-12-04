import { Link } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn";
import { marketMeta } from "../../lib/skate";
import type { Strategy } from "../../lib/strategies";
import { fmtLevShort } from "../trade/lib";
import { AssetMark, Skeleton } from "../ui";
import { fmtApy } from "./fmt";
import { StrategyLink } from "./StrategyTable";

const apyTone = (s: Strategy) => (s.apy !== null && s.apy > 0 ? "text-up" : "text-ink-2");

/** Beside the card on desktop: every strategy, the current one highlighted, and the way back to the table. */
export function StrategyRail({ rows, current, className }: { rows: Strategy[]; current: string; className?: string }) {
  return (
    <nav aria-label="Strategies" className={cn("rounded-card border border-line bg-panel p-3 shadow-card", className)}>
      <h2 className="px-2 pt-1 pb-2 text-[13px] font-medium text-ink-3">Strategies</h2>
      <ul className="flex flex-col gap-0.5">
        {rows.length === 0 && (
          <li className="flex items-center gap-3 px-2 py-2.5">
            <Skeleton className="size-9 rounded-full" />
            <Skeleton className="h-4 w-24" />
          </li>
        )}
        {rows.map((s) => {
          const here = s.key === current;
          const meta = marketMeta(s.symbol);
          return (
            <li key={s.key}>
              <StrategyLink
                s={s}
                aria-current={here ? "page" : undefined}
                className={cn(
                  "flex items-center gap-3 rounded-tile border px-2 py-2.5 transition-colors",
                  here ? "border-line-strong bg-raised" : "border-transparent hover:bg-raised/60",
                )}
              >
                <AssetMark symbol={s.symbol} size={36} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-semibold">{s.symbol}</span>
                  <span className="block truncate text-xs font-medium text-ink-3">
                    {meta.issuer ?? meta.name}
                    {!s.open && " · your loop"}
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className={cn("num block text-sm font-semibold", apyTone(s))}>{s.apy === null ? "—" : fmtApy(s.apy)}</span>
                  <span className="num block text-xs font-medium text-ink-3">at {fmtLevShort(s.lev)}</span>
                </span>
              </StrategyLink>
            </li>
          );
        })}
      </ul>
      <Link
        to="/earn"
        className="mt-2 flex items-center justify-between gap-2 border-t border-line px-2 pt-3 pb-1 text-sm font-semibold text-ink-2 transition-colors hover:text-ink"
      >
        All strategies
        <ChevronRight width={16} height={16} aria-hidden />
      </Link>
    </nav>
  );
}

/** The rail on phones: a row of chips above the card that scrolls sideways, led by the way back to the table. */
export function StrategyChips({ rows, current, className }: { rows: Strategy[]; current: string; className?: string }) {
  return (
    <nav aria-label="Strategies" className={cn("-mx-3 w-[calc(100%+1.5rem)] overflow-x-auto px-3 [scrollbar-width:none] sm:-mx-8 sm:w-[calc(100%+4rem)] sm:px-8", className)}>
      <ul className="flex w-max gap-2">
        <li>
          <Link to="/earn" aria-label="All strategies" className="flex h-11 items-center rounded-full border border-line bg-panel px-3.5 text-ink-2 transition-colors hover:text-ink">
            <ArrowLeft width={18} height={18} aria-hidden />
          </Link>
        </li>
        {rows.map((s) => {
          const here = s.key === current;
          return (
            <li key={s.key}>
              <StrategyLink
                s={s}
                aria-current={here ? "page" : undefined}
                className={cn(
                  "flex h-11 items-center gap-2 rounded-full border py-1 pr-3.5 pl-1 transition-colors",
                  here ? "border-line-strong bg-raised" : "border-line bg-panel hover:bg-raised",
                )}
              >
                <AssetMark symbol={s.symbol} size={32} />
                <span className="text-sm font-semibold">{s.symbol}</span>
                <span className={cn("num text-sm font-semibold", apyTone(s))}>{s.apy === null ? "—" : fmtApy(s.apy)}</span>
              </StrategyLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
