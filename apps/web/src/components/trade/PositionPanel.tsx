import type { IncreasePlan, MarketSnapshot } from "@skate/sdk";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useId } from "react";
import { cn } from "../../lib/cn";
import { snapBorrowApr } from "../../lib/compare";
import { fmtPct, fmtToken, fmtUsd } from "../../lib/format";
import { isFixture } from "../../lib/funding";
import { PayoffChart } from "../PayoffChart";
import { Stat } from "../ui";
import { EASE, fmtPct0, fmtPctTrim, type CostCompare } from "./lib";

/**
 * What the plan would give you: payoff, risk and fees, and what a year of holding costs here versus on perps.
 * Stats dim while a newer plan is on its way.
 */
export function PositionPanel(p: {
  snap: MarketSnapshot;
  plan: IncreasePlan;
  current: boolean;
  lev: number;
  liqPrice: number | null;
  equityUsd: number;
  lltv: number;
  ghostLev?: number;
  /** skate9's fee on each trade for whoever takes this one, in bps (0: none). */
  tradeFeeBps: number;
  cmp: CostCompare | null;
  costOpen: boolean;
  onCostOpen: (open: boolean) => void;
  className?: string;
}) {
  const { snap, plan } = p;
  const met = plan.preview.metrics;
  const equity = Number(met.equity) / 1e6;
  const debtUsd = Number(plan.preview.debt) / 1e6;
  const swappedUsd = Number(plan.args.borrowAssets + plan.args.equityLoan) / 1e6;
  const swapFee = (swappedUsd * snap.swapFeeBps) / 10_000;
  const impact = Math.max(0, plan.preview.oracleDeviationBps - snap.swapFeeBps) / 10_000;
  const worst = Number(plan.preview.worstCaseSwapCost > 0n ? plan.preview.worstCaseSwapCost : 0n) / 1e6;
  const yearly = debtUsd * snapBorrowApr(snap);
  const skateFee = Number(plan.preview.skateFee ?? 0n) / 1e6;
  const health = met.healthFactor;

  return (
    <aside
      aria-label="Position preview"
      className={cn("rounded-card border border-line bg-panel px-[22px] py-[18px] shadow-card", p.className)}
    >
      <h2 className="text-[15px] font-semibold">Payoff</h2>
      <PayoffChart
        className="mt-3"
        symbol={snap.market.symbol}
        price={snap.priceUsd}
        equityUsd={p.current ? equity : p.equityUsd}
        leverage={p.lev}
        liqPrice={p.liqPrice}
        ghost={p.ghostLev !== undefined ? { leverage: p.ghostLev } : undefined}
      />
      <div className="my-3 h-px bg-line" />
      <dl
        aria-busy={!p.current}
        className={cn("grid grid-cols-2 gap-x-4 gap-y-3 transition-opacity duration-150", !p.current && "opacity-55")}
      >
        <Stat label="LTV" value={fmtPctTrim(met.ltv)} sub={`of ${fmtPctTrim(p.lltv)}`}>
          <span aria-hidden className="relative mt-1 block h-1 rounded-full bg-chip">
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink transition-[width] duration-300" style={{ width: `${Math.min(met.ltv, 1) * 100}%` }} />
            <span className="absolute -top-[3px] h-2.5 w-0.5 -translate-x-1/2 rounded-full bg-down" style={{ left: `${p.lltv * 100}%` }} />
          </span>
        </Stat>
        <Stat label="Health" value={Number.isFinite(health) ? health.toFixed(2) : "—"} tone={health < 1.05 ? "down" : undefined} />
        <Stat label="Debt" value={`${fmtToken(plan.preview.debt, 6, debtUsd < 10 ? 2 : 0)} USDG`} />
        <Stat label="Borrow APY" value={fmtPct(snap.borrowApy)} />
        <Stat label="Swap fee" value={fmtUsd(swapFee, { cents: true })} sub={fmtPct(snap.swapFeeBps / 10_000)} />
        {p.tradeFeeBps > 0 && <Stat label="skate9 fee" value={fmtUsd(skateFee, { cents: true })} sub={fmtPct(p.tradeFeeBps / 10_000)} />}
        <Stat label="Price impact" value={fmtPct(impact)} />
        <Stat
          label="Max slippage"
          value={`≤ ${fmtUsd(worst, { cents: worst < 100 })}`}
          sub={equity > 0 ? `${fmtPctTrim(worst / equity)} of equity` : undefined}
        />
        <Stat
          label="Net cost"
          value={`${fmtUsd(yearly, { cents: yearly < 10 })}/yr`}
          sub={equity > 0 ? fmtPctTrim(yearly / equity) : undefined}
        />
      </dl>
      {p.cmp && (
        <>
          <div className="my-3 h-px bg-line" />
          <CostPerYear cmp={p.cmp} open={p.costOpen} onOpen={p.onCostOpen} />
        </>
      )}
    </aside>
  );
}

/** skate9's yearly carry against the perp range, with the per-venue list behind the toggle. */
export function CostPerYear({ cmp, open, onOpen }: { cmp: CostCompare; open: boolean; onOpen: (o: boolean) => void }) {
  const listId = useId();
  const scale = Math.max(cmp.perpMax, cmp.loopPct, 0.01) * 1.1;
  const w = (x: number) => `${Math.max((Math.max(x, 0) / scale) * 100, 1.5)}%`;
  const cheaper = cmp.save > 0;
  const range = cmp.perpMin === cmp.perpMax ? fmtPct0(cmp.perpMin) : `${Math.round(cmp.perpMin * 100)}–${fmtPct0(cmp.perpMax)}`;
  return (
    <section id="trade-cost" aria-label="Cost per year" className="scroll-mt-24">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-medium text-ink-3">Cost per year</h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => onOpen(!open)}
          className={cn("inline-flex items-center gap-1 text-[13px] font-semibold", cheaper ? "text-up" : "text-ink-2")}
        >
          {cheaper ? `${fmtPct0(cmp.save)} cheaper` : `${fmtPct0(-cmp.save)} pricier`}
          <ChevronDown width={14} height={14} aria-hidden className={cn("transition-transform duration-200", open && "rotate-180")} />
        </button>
      </div>
      <dl className="mt-2.5 flex flex-col gap-2.5 text-[13px]">
        <div className="flex items-center gap-3">
          <dt className="w-[52px] shrink-0 font-semibold">skate9</dt>
          <dd className="relative h-2 flex-1 rounded-full" aria-hidden>
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink transition-[width] duration-300" style={{ width: w(cmp.loopPct) }} />
          </dd>
          <dd className="num w-[60px] shrink-0 text-right font-semibold">{fmtPctTrim(cmp.loopPct)}</dd>
        </div>
        <div className="flex items-center gap-3">
          <dt className="w-[52px] shrink-0 font-medium text-ink-2">Perps</dt>
          <dd className="relative h-2 flex-1 rounded-full" aria-hidden>
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink/20 transition-[width] duration-300" style={{ width: w(cmp.perpMin) }} />
            <span
              className="absolute inset-y-0 rounded-full bg-ink/10 transition-[left,width] duration-300"
              style={{ left: w(cmp.perpMin), width: `${(Math.max(cmp.perpMax - cmp.perpMin, 0) / scale) * 100}%` }}
            />
          </dd>
          <dd className="num w-[60px] shrink-0 text-right font-semibold text-ink-2">{range}</dd>
        </div>
      </dl>
      <p className="mt-2 text-xs text-ink-3">
        Held {cmp.short.days} days:{" "}
        {cmp.short.save > 0.005 ? `${fmtPct0(cmp.short.save)} cheaper` : cmp.short.save < -0.005 ? "perps cost less" : "about the same as perps"}
      </p>
      <AnimatePresence initial={false}>
        {open && (
          <m.div
            id={listId}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.24, ease: EASE }}
            className="overflow-hidden"
          >
            <ul className="mt-3 flex flex-col divide-y divide-line rounded-tile bg-raised px-3.5 text-[13px]">
              {cmp.venues.map((v) => (
                <li key={v.venue} className="flex items-center gap-3 py-2.5">
                  <a
                    href={v.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex min-w-0 flex-1 items-center gap-1 font-semibold hover:underline"
                  >
                    <span className="truncate">{v.name}</span>
                    <ArrowUpRight width={13} height={13} aria-hidden className="shrink-0 text-ink-3" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                  <span className="num text-ink-3">{fmtPctTrim(v.rate)} funding</span>
                  <span className="num w-14 text-right font-semibold">{fmtPctTrim(v.pct)}</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-ink-3">
              Yearly cost as a share of your deposit, with the fees paid on opening and closing spread over a year. Perps:
              30-day funding on the full position.
              {isFixture && " Sample rates."}
            </p>
          </m.div>
        )}
      </AnimatePresence>
    </section>
  );
}
