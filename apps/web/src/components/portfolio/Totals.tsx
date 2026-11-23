import { cn } from "../../lib/cn";
import { fmtUsd } from "../../lib/format";
import { pnlTone, type PnlStatus } from "../../lib/pnl";
import { Skeleton } from "../ui";
import { PNL_TEXT, pnlPctText, pnlUsdText } from "./fmt";

const fmtEquity = (n: number) => fmtUsd(n, { cents: true });
/** "$6,508.75" with the cents dimmed (App v2): the dollars are the number. */
function Equity({ value }: { value: number }) {
  const s = fmtEquity(value);
  const dot = s.lastIndexOf(".");
  return (
    <span className="num mt-2 block text-[40px] leading-none font-semibold tracking-[-0.035em] sm:text-[52px]">
      {dot < 0 ? s : s.slice(0, dot)}
      {dot >= 0 && <span className="text-ink/35">{s.slice(dot)}</span>}
    </span>
  );
}

function SideStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1.5 sm:items-end">
      <dt className="text-[13px] font-medium text-ink-2">{label}</dt>
      <dd className="num text-lg font-semibold">{value}</dd>
    </div>
  );
}

/**
 * Total equity (big), unrealized P&L under it, exposure and debt on the right. `note`: what the totals leave out, in a
 * line under them.
 */
export function Totals({
  equity,
  exposure,
  debt,
  pnl,
  pnlPct,
  pnlStatus,
  note,
}: {
  equity: number;
  exposure: number;
  debt: number;
  pnl: number | null;
  pnlPct: number | null;
  pnlStatus: PnlStatus;
  note?: string;
}) {
  const tone = pnlTone(pnl ?? 0, pnlPct);
  return (
    <section aria-label="Totals" className="flex flex-wrap items-end justify-between gap-x-10 gap-y-5 px-1 pb-4">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink-2">Total equity</p>
        <Equity value={equity} />
        <div className="mt-3 flex h-[21px] items-center gap-2 text-[15px] font-medium">
          {pnlStatus === "loading" ? (
            <Skeleton className="h-4 w-44" />
          ) : pnl === null ? (
            <span className="text-ink-3" title="Needs historical prices from the RPC">
              P&L unavailable
            </span>
          ) : (
            <>
              <span className={cn("num font-semibold", PNL_TEXT[tone])}>{pnlUsdText(pnl, tone)}</span>
              <span className="text-ink-3">
                {pnlPct !== null && <span className="num">{pnlPctText(pnlPct, tone)} </span>}
                unrealized
              </span>
            </>
          )}
        </div>
      </div>
      <dl className="flex gap-10 sm:pb-0.5">
        <SideStat label="Exposure" value={fmtUsd(exposure, { cents: false })} />
        <SideStat label="Debt" value={fmtUsd(debt, { cents: false })} />
      </dl>
      {note && <p className="w-full text-[13px] font-medium text-ink-3">{note}</p>}
    </section>
  );
}

export function TotalsSkeleton() {
  return (
    <div aria-hidden className="flex items-end justify-between gap-8 px-1 pb-5">
      <div>
        <Skeleton className="h-4 w-24" />
        <Skeleton className="mt-3.5 h-11 w-56" />
        <Skeleton className="mt-3 h-4 w-40" />
      </div>
      <div className="hidden gap-8 pb-1.5 sm:flex">
        <Skeleton className="h-10 w-16" />
        <Skeleton className="h-10 w-16" />
      </div>
    </div>
  );
}
