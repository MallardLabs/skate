import { toHuman, type IncreasePlan, type MarketSnapshot } from "@skate/sdk";
import { cn } from "../../lib/cn";
import { breakEvenBorrow, netApy } from "../../lib/earn";
import { fmtPct, fmtToken, fmtUsd } from "../../lib/format";
import { signedPct } from "../portfolio/fmt";
import { fmtLevShort, fmtPctTrim } from "../trade/lib";
import { AnimatedNumber, FeesLabel, Stat } from "../ui";
import { fmtApy, fmtRate } from "./fmt";
import { NetApyChart } from "./NetApyChart";

/**
 * What the loop would earn: net APY against the borrow rate, the position's risk and fees, and the gain over simply
 * holding the token. Rates follow the slider at once; the plan's stats dim while a newer plan is on its way.
 */
export function EarnPanel({
  snap,
  plan,
  current,
  lev,
  lltv,
  yieldApy,
  tradeFeeBps,
  className,
}: {
  snap: MarketSnapshot;
  plan: IncreasePlan;
  current: boolean;
  lev: number;
  lltv: number;
  yieldApy: number;
  /** skate9's fee on each trade for whoever takes this one, in bps (0: none). */
  tradeFeeBps: number;
  className?: string;
}) {
  const met = plan.preview.metrics;
  // Loan-token amounts in dollars, at the market's loan decimals (D-07).
  const loan = snap.market.loan;
  const usd = (raw: bigint) => toHuman(raw, loan.decimals);
  const debtUsd = usd(plan.preview.debt);
  const swappedUsd = usd(plan.args.borrowAssets + plan.args.equityLoan);
  const swapFee = (swappedUsd * snap.swapFeeBps) / 10_000;
  const skateFee = usd(plan.preview.skateFee ?? 0n);
  const health = met.healthFactor;
  const net = netApy(yieldApy, snap.borrowApy, lev);
  const be = breakEvenBorrow(yieldApy, lev);

  return (
    <aside aria-label="Loop preview" className={cn("rounded-card border border-line bg-panel px-[22px] py-[18px] shadow-card", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold">Net APY</h2>
        <span className="text-xs font-medium text-ink-3">by borrow rate</span>
      </div>
      <NetApyChart className="mt-3" yieldApy={yieldApy} borrowApy={snap.borrowApy} lev={lev} />
      <div className="my-3 h-px bg-line" />
      <dl aria-busy={!current} className={cn("grid grid-cols-2 gap-x-4 gap-y-3 transition-opacity duration-150", !current && "opacity-55")}>
        <Stat label="Native yield" value={fmtPct(yieldApy)} />
        <Stat label="Borrow APY" value={fmtPct(snap.borrowApy)} />
        <Stat
          label="Net APY"
          value={<AnimatedNumber value={net} format={fmtApy} />}
          sub={`at ${fmtLevShort(lev)}`}
          tone={net >= 0 ? "up" : "down"}
        />
        <Stat label="Break-even borrow" value={<AnimatedNumber value={Number.isFinite(be) ? be : null} format={fmtRate} />} />
        <Stat label="LTV" value={fmtPct(met.ltv, 1)} sub={`of ${fmtPctTrim(lltv)}`}>
          <span aria-hidden className="relative mt-1 block h-1 rounded-full bg-chip">
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink transition-[width] duration-300" style={{ width: `${Math.min(met.ltv, 1) * 100}%` }} />
            <span className="absolute -top-[3px] h-2.5 w-0.5 -translate-x-1/2 rounded-full bg-down" style={{ left: `${lltv * 100}%` }} />
          </span>
        </Stat>
        <Stat label="Health" value={Number.isFinite(health) ? health.toFixed(2) : "—"} tone={health < 1.05 ? "down" : undefined} />
        <Stat label="Debt" value={`${fmtToken(plan.preview.debt, loan.decimals, debtUsd < 10 ? 2 : 0)} ${loan.symbol}`} />
        <Stat
          label={
            <FeesLabel
              parts={[
                ["Swap", `${fmtUsd(swapFee, { cents: true })} (${fmtPct(snap.swapFeeBps / 10_000)})`],
                ...(tradeFeeBps > 0 ? [["skate9", `${fmtUsd(skateFee, { cents: true })} (${fmtPct(tradeFeeBps / 10_000)})`] as [string, string]] : []),
              ]}
            />
          }
          value={fmtUsd(swapFee + skateFee, { cents: true })}
          sub={fmtPct((snap.swapFeeBps + tradeFeeBps) / 10_000)}
        />
      </dl>
      <div className="my-3 h-px bg-line" />
      <VsHolding symbol={snap.market.symbol} loop={net} hold={yieldApy} />
    </aside>
  );
}

/** The loop's net APY next to just holding the token, as two bars. */
function VsHolding({ symbol, loop, hold }: { symbol: string; loop: number; hold: number }) {
  const scale = Math.max(loop, hold, 0.01) * 1.22;
  const w = (x: number) => `${Math.max((Math.max(x, 0) / scale) * 100, 1.5)}%`;
  const delta = loop - hold;
  return (
    <section aria-label={`Compared with holding ${symbol}`}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-medium text-ink-3">vs. holding {symbol}</h3>
        <p className={cn("num text-[13px] font-semibold", delta >= 0 ? "text-up" : "text-down")}>{signedPct(delta)} a year</p>
      </div>
      <dl className="mt-2.5 flex flex-col gap-2.5 text-[13px]">
        <div className="flex items-center gap-3">
          <dt className="w-[52px] shrink-0 font-semibold">Loop</dt>
          <dd className="relative h-2 flex-1 rounded-full" aria-hidden>
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink transition-[width] duration-300" style={{ width: w(loop) }} />
          </dd>
          <dd className="w-[60px] shrink-0 text-right font-semibold">
            <AnimatedNumber value={loop} format={fmtApy} />
          </dd>
        </div>
        <div className="flex items-center gap-3">
          <dt className="w-[52px] shrink-0 font-medium text-ink-2">Hold</dt>
          <dd className="relative h-2 flex-1 rounded-full" aria-hidden>
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink/20 transition-[width] duration-300" style={{ width: w(hold) }} />
          </dd>
          <dd className="num w-[60px] shrink-0 text-right font-semibold text-ink-2">{fmtApy(hold)}</dd>
        </div>
      </dl>
    </section>
  );
}
