import { toHuman, type IncreasePlan, type MarketSnapshot } from "@skate/sdk";
import { ArrowUpRight, ChevronDown, X } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useId, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { fmtPct, fmtToken, fmtUsd } from "../../lib/format";
import { isFixture } from "../../lib/funding";
import { PayoffChart } from "../PayoffChart";
import { HairRow } from "../Figures";
import { FeesLabel, InfoTip, Segmented } from "../ui";
import { EASE, fmtPct0, fmtPctTrim, holdCost, type CostCompare } from "./lib";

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
  /** Where trims would start, when this market has them (TrimsRow). */
  trims?: ReactNode;
  /** Close the panel (the card's Details row opens it). */
  onClose?: () => void;
  costOpen: boolean;
  onCostOpen: (open: boolean) => void;
  className?: string;
}) {
  const { snap, plan } = p;
  const met = plan.preview.metrics;
  // Loan-token amounts, valued at $1 each (2026-10-29 final R-3: the token's own decimals, not 6).
  const dec = snap.market.loan.decimals;
  const equity = toHuman(met.equity, dec);
  const debtUsd = toHuman(plan.preview.debt, dec);
  const swappedUsd = toHuman(plan.args.borrowAssets + plan.args.equityLoan, dec);
  const swapFee = (swappedUsd * snap.swapFeeBps) / 10_000;
  const impact = Math.max(0, plan.preview.oracleDeviationBps - snap.swapFeeBps) / 10_000;
  const worst = toHuman(plan.preview.worstCaseSwapCost > 0n ? plan.preview.worstCaseSwapCost : 0n, dec);
  const skateFee = toHuman(plan.preview.skateFee ?? 0n, dec);

  return (
    <aside
      aria-label="Position preview"
      className={cn("rounded-card border border-line bg-panel px-[22px] py-5 shadow-card", p.className)}
    >
      <div className="flex items-center justify-between">
        <h2 className="text-[15px] font-semibold">Payoff</h2>
        {p.onClose && (
          <button
            type="button"
            aria-label="Hide details"
            onClick={p.onClose}
            className="-m-1.5 flex size-8 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-raised hover:text-ink"
          >
            <X width={18} height={18} aria-hidden />
          </button>
        )}
      </div>
      <PayoffChart
        className="mt-3"
        symbol={snap.market.symbol}
        price={snap.priceUsd}
        equityUsd={p.current ? equity : p.equityUsd}
        leverage={p.lev}
        liqPrice={p.liqPrice}
        ghost={p.ghostLev !== undefined ? { leverage: p.ghostLev } : undefined}
      />
      {/* Hairline rows (App v2): the card already shows liquidation, cost and health, so these are the rest. */}
      <dl aria-busy={!p.current} className={cn("mt-4 border-t border-line transition-opacity duration-150", !p.current && "opacity-55")}>
        <HairRow k="LTV" sub={`of ${fmtPctTrim(p.lltv)}`}>
          {fmtPctTrim(met.ltv)}
        </HairRow>
        <HairRow k="Borrow APY">{fmtPct(snap.borrowApy)}</HairRow>
        <HairRow k="Debt">{`${fmtToken(plan.preview.debt, dec, debtUsd < 10 ? 2 : 0)} ${snap.market.loan.symbol}`}</HairRow>
        <HairRow
          k={
            <FeesLabel
              parts={[
                ["Swap", `${fmtUsd(swapFee, { cents: true })} (${fmtPct(snap.swapFeeBps / 10_000)})`],
                ...(p.tradeFeeBps > 0 ? [["skate9", `${fmtUsd(skateFee, { cents: true })} (${fmtPct(p.tradeFeeBps / 10_000)})`] as [string, string]] : []),
              ]}
            />
          }
          sub={fmtPct((snap.swapFeeBps + p.tradeFeeBps) / 10_000)}
        >
          {fmtUsd(swapFee + skateFee, { cents: true })}
        </HairRow>
        <HairRow k="Price impact">{fmtPct(impact)}</HairRow>
        <HairRow k="Max slippage" sub={equity > 0 ? `${fmtPctTrim(worst / equity)} of equity` : undefined}>
          {`≤ ${fmtUsd(worst, { cents: worst < 100 })}`}
        </HairRow>
        {p.trims && <div className="border-b border-line py-2.5 last:border-b-0">{p.trims}</div>}
        <HairRow k="Borrowable">{fmtUsd(toHuman(snap.liquidity, dec), { compact: true, cents: toHuman(snap.liquidity, dec) < 100 })}</HairRow>
      </dl>
      {p.cmp && (
        <div className="mt-4">
          <CostPerYear cmp={p.cmp} equityUsd={p.current ? equity : p.equityUsd} open={p.costOpen} onOpen={p.onCostOpen} />
        </div>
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
 * headline, by default). The verdict opens each venue's cost.
 */
export function CostPerYear({
  cmp,
  equityUsd,
  open,
  onOpen,
}: {
  cmp: CostCompare;
  equityUsd: number;
  open: boolean;
  onOpen: (o: boolean) => void;
}) {
  const listId = useId();
  const [days, setDays] = useState<number>(365);
  const h = holdCost(cmp, days, equityUsd > 0 ? equityUsd : 1_000);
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
                  <span className="num text-ink-3">{fmtPctTrim(v.rate)} funding</span>
                  <span className="num w-14 text-right font-semibold text-ink-2">{usd(v.usd)}</span>
                </li>
              ))}
            </ul>
            {isFixture && <p className="mt-1.5 text-xs text-ink-3">Sample rates.</p>}
          </m.div>
        )}
      </AnimatePresence>
    </section>
  );
}
