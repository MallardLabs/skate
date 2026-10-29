import type { IncreasePlan, MarketSnapshot } from "@skate/sdk";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useId, useMemo, useState } from "react";
import { cn } from "../../lib/cn";
import { snapBorrowApr } from "../../lib/compare";
import { fmtPct, fmtToken, fmtUsd } from "../../lib/format";
import { isFixture } from "../../lib/funding";
import { PayoffChart } from "../PayoffChart";
import { FeesLabel, InfoTip, Segmented, Stat } from "../ui";
import { EASE, fmtPct0, fmtPctTrim, fmtVenueFunding, fundingNote, holdCost, type CostCompare } from "./lib";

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
  /** The comparison for another hold, with each venue's funding for that horizon. */
  compareFor?: (days: number) => CostCompare | null;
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
        <Stat label="Debt" value={`${fmtToken(plan.preview.debt, 6, debtUsd < 10 ? 2 : 0)} ${snap.market.loan.symbol}`} />
        <Stat label="Borrow APY" value={fmtPct(snap.borrowApy)} />
        <Stat
          label={
            <FeesLabel
              parts={[
                ["Swap", `${fmtUsd(swapFee, { cents: true })} (${fmtPct(snap.swapFeeBps / 10_000)})`],
                ...(p.tradeFeeBps > 0 ? [["skate9", `${fmtUsd(skateFee, { cents: true })} (${fmtPct(p.tradeFeeBps / 10_000)})`] as [string, string]] : []),
              ]}
            />
          }
          value={fmtUsd(swapFee + skateFee, { cents: true })}
          sub={fmtPct((snap.swapFeeBps + p.tradeFeeBps) / 10_000)}
        />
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
          <CostPerYear
            cmp={p.cmp}
            compareFor={p.compareFor}
            equityUsd={p.current ? equity : p.equityUsd}
            open={p.costOpen}
            onOpen={p.onCostOpen}
          />
        </>
      )}
    </aside>
  );
}

const HOLDS = [
  { value: 7, label: "7d" },
  { value: 30, label: "30d" },
  { value: 90, label: "90d" },
  { value: 365, label: "1y" },
] as const;

/**
 * What holding costs here against the perp range, fees included, over a hold the user picks (a year, like the
 * headline, by default). Each hold quotes the venues' funding for its own horizon. The verdict opens each venue's cost.
 */
export function CostPerYear({
  cmp,
  compareFor,
  equityUsd,
  open,
  onOpen,
}: {
  /** The comparison for a year's hold. */
  cmp: CostCompare;
  /** The comparison for another hold; without it, the year's rates stand in. */
  compareFor?: (days: number) => CostCompare | null;
  equityUsd: number;
  open: boolean;
  onOpen: (o: boolean) => void;
}) {
  const listId = useId();
  const [days, setDays] = useState<number>(365);
  const held = useMemo(() => (days === 365 || !compareFor ? cmp : (compareFor(days) ?? cmp)), [cmp, compareFor, days]);
  const h = holdCost(held, days, equityUsd > 0 ? equityUsd : 1_000);
  const holdLabel = HOLDS.find((x) => x.value === days)?.label ?? `${days}d`;
  const scale = Math.max(h.max, h.loop, 0.01) * 1.1;
  const w = (x: number) => `${Math.max((Math.max(x, 0) / scale) * 100, 1.5)}%`;
  const cheaper = h.save > 0;
  const usd = (x: number) => fmtUsd(x, { cents: x < 10 });
  const range = Math.round(h.min) === Math.round(h.max) ? usd(h.min) : `${usd(h.min)}–${usd(h.max).replace("$", "")}`;
  return (
    <section id="trade-cost" aria-label="Cost if held" className="scroll-mt-24">
      <div className="flex items-center justify-between gap-3">
        <h3 className="inline-flex items-center gap-1 text-xs font-medium text-ink-3">
          Cost if held
          <InfoTip label="About this cost" align="start">
            Fees included
          </InfoTip>
        </h3>
        <Segmented label="How long you hold" size="sm" tone="soft" value={days} options={HOLDS} onChange={setDays} />
      </div>
      <dl className="mt-2.5 flex flex-col gap-2.5 text-[13px]">
        <div className="flex items-center gap-3">
          <dt className="w-[52px] shrink-0 font-semibold">skate9</dt>
          <dd className="relative h-2 flex-1 rounded-full" aria-hidden>
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink transition-[width] duration-300" style={{ width: w(h.loop) }} />
          </dd>
          <dd className="num w-[84px] shrink-0 text-right font-semibold">{usd(h.loop)}</dd>
        </div>
        <div className="flex items-center gap-3">
          <dt className="w-[52px] shrink-0 font-medium text-ink-2">Perps</dt>
          <dd className="relative h-2 flex-1 rounded-full" aria-hidden>
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink/20 transition-[width] duration-300" style={{ width: w(h.min) }} />
            <span
              className="absolute inset-y-0 rounded-full bg-ink/10 transition-[left,width] duration-300"
              style={{ left: w(h.min), width: `${(Math.max(h.max - h.min, 0) / scale) * 100}%` }}
            />
          </dd>
          <dd className="num w-[84px] shrink-0 text-right font-semibold text-ink-2">{range}</dd>
        </div>
      </dl>
      <div className="mt-2 flex justify-end">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => onOpen(!open)}
          className={cn("inline-flex items-center gap-1 text-[13px] font-semibold", cheaper ? "text-up" : "text-ink-2")}
        >
          {cheaper ? `${fmtPct0(h.save)} cheaper` : `${fmtPct0(-h.save)} pricier`}
          <ChevronDown width={14} height={14} aria-hidden className={cn("transition-transform duration-200", open && "rotate-180")} />
        </button>
      </div>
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
            <ul className="mt-2 flex flex-col divide-y divide-line rounded-xl bg-raised px-3 text-xs">
              {h.venues.map((v) => (
                <li key={v.venue} className="flex items-center gap-2 py-1.5">
                  <a
                    href={v.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex min-w-0 flex-1 items-center gap-0.5 font-semibold hover:underline"
                  >
                    <span className="truncate">{v.name}</span>
                    <ArrowUpRight width={11} height={11} aria-hidden className="shrink-0 text-ink-3" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                  <span className="num shrink-0 whitespace-nowrap text-ink-3">{fmtVenueFunding(v)}</span>
                  <span className="num w-14 text-right font-semibold text-ink-2">{usd(v.usd)}</span>
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-xs text-ink-3">
              {fundingNote(h.venues, holdLabel)}
              {isFixture && " Sample rates."}
            </p>
          </m.div>
        )}
      </AnimatePresence>
    </section>
  );
}
