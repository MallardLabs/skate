import { marketKey, toHuman, type IncreasePlan, type MarketSnapshot } from "@skate/sdk";
import { cn } from "../../lib/cn";
import { breakEvenBorrow, netApy } from "../../lib/earn";
import { fmtPct, fmtToken, fmtUsd } from "../../lib/format";
import type { compareAt } from "../../lib/strategies";
import { signedPct } from "../portfolio/fmt";
import { fmtLevShort, fmtPctTrim } from "../trade/lib";
import { HairRow } from "../Figures";
import { AnimatedNumber, FeesLabel } from "../ui";
import { fmtApy, fmtRate } from "./fmt";
import { NetApyChart } from "./NetApyChart";

type Compared = ReturnType<typeof compareAt>[number];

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
  others,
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
  /** Every open strategy's net APY at this leverage within its own cap (compareAt), this one included. */
  others?: Compared[];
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
    <aside aria-label="Loop preview" className={cn("rounded-card border border-line bg-panel px-[22px] py-5 shadow-card", className)}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold">Net APY</h2>
      </div>
      <NetApyChart className="mt-3" yieldApy={yieldApy} borrowApy={snap.borrowApy} lev={lev} />
      {/* Hairline rows (App v2): the card already shows net APY, liquidation and health. */}
      <dl aria-busy={!current} className={cn("mt-4 border-t border-line transition-opacity duration-150", !current && "opacity-55")}>
        <HairRow k="Native yield">{fmtPct(yieldApy)}</HairRow>
        <HairRow k="Borrow APY" sub={`net ${fmtApy(net)} at ${fmtLevShort(lev)}`}>
          {fmtPct(snap.borrowApy)}
        </HairRow>
        <HairRow k="Break-even borrow">
          <AnimatedNumber value={Number.isFinite(be) ? be : null} format={fmtRate} />
        </HairRow>
        <HairRow k="LTV" sub={`of ${fmtPctTrim(lltv)}`} tone={health < 1.05 ? "down" : undefined}>
          {fmtPct(met.ltv, 1)}
        </HairRow>
        <HairRow k="Debt">{`${fmtToken(plan.preview.debt, loan.decimals, debtUsd < 10 ? 2 : 0)} ${loan.symbol}`}</HairRow>
        <HairRow
          k={
            <FeesLabel
              parts={[
                ["Swap", `${fmtUsd(swapFee, { cents: true })} (${fmtPct(snap.swapFeeBps / 10_000)})`],
                ...(tradeFeeBps > 0 ? [["skate9", `${fmtUsd(skateFee, { cents: true })} (${fmtPct(tradeFeeBps / 10_000)})`] as [string, string]] : []),
              ]}
            />
          }
          sub={fmtPct((snap.swapFeeBps + tradeFeeBps) / 10_000)}
        >
          {fmtUsd(swapFee + skateFee, { cents: true })}
        </HairRow>
      </dl>
      <div className="mt-4">
        <VsHolding symbol={snap.market.symbol} loop={net} hold={yieldApy} />
      </div>
      {others && others.length > 1 && (
        <div className="mt-5">
          <VsStrategies rows={others} current={marketKey(snap.market)} lev={lev} />
        </div>
      )}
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

/** This strategy's net APY against the others', each at the user's leverage within its own cap, as bars. */
function VsStrategies({ rows, current, lev }: { rows: Compared[]; current: string; lev: number }) {
  const scale = Math.max(...rows.map((r) => r.apy), 0.01) * 1.08;
  const w = (x: number) => `${Math.max((Math.max(x, 0) / scale) * 100, 1.5)}%`;
  return (
    <section aria-label="Compared with the other strategies">
      <h3 className="text-xs font-medium text-ink-3">vs. other strategies</h3>
      <dl className="mt-2.5 flex flex-col gap-2.5 text-[13px]">
        {rows.map((r) => {
          const here = r.key === current;
          // A strategy whose cap is under this leverage is quoted at its cap.
          const capped = r.lev < lev - 1e-9;
          return (
            <div key={r.key} className="flex items-center gap-3">
              <dt className={cn("w-[76px] shrink-0 truncate", here ? "font-semibold" : "font-medium text-ink-2")}>{r.symbol}</dt>
              <dd className="relative h-2 flex-1 rounded-full" aria-hidden>
                <span
                  className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-300", here ? "bg-ink" : "bg-ink/20")}
                  style={{ width: w(r.apy) }}
                />
              </dd>
              <dd className={cn("num shrink-0 text-right font-semibold", here ? "" : "text-ink-2")}>
                {capped && <span className="mr-1.5 text-xs font-medium text-ink-3">at {fmtLevShort(r.lev)}</span>}
                <span className="inline-block w-[52px]">
                  <AnimatedNumber value={r.apy} format={fmtApy} />
                </span>
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
