import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { fmtPrice, fmtUsd } from "../../lib/format";
import { marketMeta } from "../../lib/skate";
import { sortStrategies, type Strategy, type StrategySort } from "../../lib/strategies";
import { fmtLevShort } from "../trade/lib";
import { AssetMark, Segmented, Skeleton } from "../ui";
import { fmtApy } from "./fmt";

/** "−9.0%": a loop's buffer to liquidation, to a tenth of a percent as in the card. */
export const fmtDrop = (d: number) => `−${(d * 100).toFixed(1)}%`;

/** Where a strategy's row goes: its card, or Portfolio for a loop it no longer takes new money into. */
export function StrategyLink({ s, className, children, ...rest }: { s: Strategy; className?: string; children: ReactNode; "aria-current"?: "page" }) {
  return s.open ? (
    <Link to="/earn" search={{ m: s.key }} className={className} {...rest}>
      {children}
    </Link>
  ) : (
    <Link to="/portfolio" search={{ m: s.symbol }} className={className} {...rest}>
      {children}
    </Link>
  );
}

/** A number cell, or a skeleton while it loads. */
const val = (v: string | null, w = "w-12") => (v === null ? <Skeleton className={cn("ml-auto h-4", w)} /> : v);

/** Earn's front page: every strategy with its net APY at its reference leverage, sortable. */
export function StrategyTable({ rows, loading }: { rows: Strategy[]; loading: boolean }) {
  const [sort, setSort] = useState<StrategySort>("apy");
  const sorted = useMemo(() => sortStrategies(rows, sort), [rows, sort]);

  return (
    <section aria-label="Strategies" className="flex w-full max-w-[1000px] flex-col gap-3">
      <Segmented
        label="Sort strategies"
        tone="soft"
        value={sort}
        onChange={setSort}
        className="self-start"
        options={[
          { value: "apy" as const, label: "Highest APY" },
          { value: "risk" as const, label: "Lowest risk" },
          { value: "room" as const, label: "Most room" },
        ]}
      />
      <div className="rounded-card border border-line bg-panel p-2 shadow-card sm:p-3">
        <div aria-hidden className="hidden gap-4 px-4 pt-2 pb-3 text-[13px] font-medium text-ink-3 lg:flex">
          <span className="flex-1">Strategy</span>
          <span className="w-24 text-right">Net APY</span>
          <span className="w-24 text-right">Native yield</span>
          <span className="w-24 text-right">Borrow</span>
          <span className="w-28 text-right">Liquidation</span>
          <span className="w-24 text-right">Room</span>
          <span className="w-4" />
        </div>
        <ul className="flex flex-col">
          {loading
            ? [0, 1].map((i) => (
                <li key={i} className="flex items-center gap-3 px-3 py-4 lg:px-4">
                  <Skeleton className="size-10 rounded-full" />
                  <Skeleton className="h-4 w-32" />
                </li>
              ))
            : sorted.map((s) => <Row key={s.key} s={s} />)}
        </ul>
      </div>
    </section>
  );
}

function Row({ s }: { s: Strategy }) {
  const meta = marketMeta(s.symbol);
  const apy = s.apy === null ? null : fmtApy(s.apy);
  return (
    <li className="border-line not-last:border-b">
      <StrategyLink
        s={s}
        className="-mx-px my-1 flex flex-col gap-3 rounded-tile px-3 py-3 transition-colors hover:bg-raised lg:flex-row lg:items-center lg:gap-4 lg:px-4"
      >
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <AssetMark symbol={s.symbol} size={40} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="text-[17px] font-semibold">{s.symbol}</span>
              {!s.open && <span className="rounded-md bg-chip px-1.5 py-0.5 text-[11px] font-semibold text-ink-2">Your loop</span>}
            </span>
            <span className="block truncate text-[13px] font-medium text-ink-3">{meta.name}</span>
          </span>
          {/* Phones: the net APY stays beside the name; the other figures sit below. */}
          <span className="text-right lg:hidden">
            <ApyCell s={s} apy={apy} />
          </span>
          <ChevronRight width={18} height={18} aria-hidden className="shrink-0 text-ink-3 lg:hidden" />
        </span>
        <span className="hidden w-24 text-right lg:block">
          <ApyCell s={s} apy={apy} />
        </span>
        {/* Two by two on narrow phones: four across cuts the labels short. */}
        <dl className="grid grid-cols-2 gap-x-2 gap-y-2.5 pl-[52px] text-right min-[400px]:grid-cols-4 lg:contents">
          <Fig k="Native yield">{val(s.native === null ? null : fmtApy(s.native))}</Fig>
          <Fig k="Borrow">{val(s.borrowApy === null ? null : fmtApy(s.borrowApy))}</Fig>
          <Fig k="Liquidation" wide sub={s.priceUsd === null ? undefined : `from ${fmtPrice(s.priceUsd, 4)}`}>
            {s.liqDrop === null ? "None" : fmtDrop(s.liqDrop)}
          </Fig>
          <Fig k="Room">{val(s.roomUsd === null ? null : fmtUsd(s.roomUsd, { compact: true }))}</Fig>
        </dl>
        <ChevronRight width={18} height={18} aria-hidden className="hidden w-4 shrink-0 text-ink-3 lg:block" />
      </StrategyLink>
    </li>
  );
}

function ApyCell({ s, apy }: { s: Strategy; apy: string | null }) {
  return (
    <>
      <span className={cn("num block text-[17px] font-semibold", s.apy !== null && s.apy > 0 ? "text-up" : "text-ink-2")}>
        {val(apy, "w-14")}
      </span>
      <span className="num block text-xs font-medium text-ink-3">at {fmtLevShort(s.lev)}</span>
    </>
  );
}

/** One figure: labelled on phones, under the table's header on desktop. */
function Fig({ k, sub, wide, children }: { k: string; sub?: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={cn("min-w-0 lg:shrink-0", wide ? "lg:w-28" : "lg:w-24")}>
      <dt className="truncate text-[11px] font-medium text-ink-3 lg:sr-only">{k}</dt>
      <dd className="num text-sm font-semibold lg:text-[15px]">{children}</dd>
      {sub && <dd className="num hidden text-xs font-medium text-ink-3 lg:block">{sub}</dd>}
    </div>
  );
}
