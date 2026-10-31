import { toHuman } from "@skate/sdk";
import { cn } from "../../lib/cn";
import { breakEvenBorrow, netApy } from "../../lib/earn";
import { fmtPct, fmtUsd } from "../../lib/format";
import { useNativeYield } from "../../lib/yields";
import { fmtApy, fmtRate } from "../earn/fmt";
import { NetApyChart } from "../earn/NetApyChart";
import { fmtHealth, fmtLiq, isLoopDanger } from "./fmt";
import { FeesLabel, Stat } from "../ui";
import { Change, Key, type PreviewProps } from "./PayoffColumn";


/**
 * The manage panel's right half for a yield loop: net APY against the borrow rate (today's leverage faint behind a
 * previewed change) and the before → after numbers that matter for a loop.
 */
export function NetApyColumn({ snap, chart, before, after, swapCost, skateFee, dim }: PreviewProps) {
  const { apy: y } = useNativeYield(snap.market.symbol);
  // Loan-token amounts in dollars, at the market's loan decimals (D-07).
  const usd = (raw: bigint) => toHuman(raw, snap.market.loan.decimals);
  const b = before.metrics;
  const a = after?.metrics;
  const ghost = chart.ghost !== undefined && Math.abs(chart.ghost - chart.leverage) >= 0.01 ? chart.ghost : undefined;
  const lev = Number.isFinite(chart.leverage) ? Math.min(chart.leverage, 50) : 50;
  const riskTone = a && isLoopDanger(a.healthFactor) ? "down" : undefined;
  // A closed loop has no leverage left to earn on.
  const apyAt = (L: number) => (Number.isFinite(L) ? fmtApy(netApy(y, snap.borrowApy, L)) : "—");
  const beAt = (L: number) => (Number.isFinite(L) ? fmtRate(breakEvenBorrow(y, L)) : "—");
  const netAfter = a && Number.isFinite(a.leverage) ? netApy(y, snap.borrowApy, a.leverage) : netApy(y, snap.borrowApy, b.leverage);

  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      <div className="flex items-center justify-between gap-3">
        <h4 className="text-[15px] font-semibold">Net APY</h4>
        {ghost !== undefined && (
          <div className="flex items-center gap-3.5 text-xs font-medium text-ink-2">
            <Key>Now</Key>
            <Key solid>After</Key>
          </div>
        )}
      </div>

      <NetApyChart yieldApy={y} borrowApy={snap.borrowApy} lev={lev} ghostLev={ghost !== undefined ? Math.min(ghost, 50) : undefined} />

      <div aria-hidden className="h-px bg-line" />

      <dl className={cn("grid grid-cols-2 gap-x-4 gap-y-3 transition-opacity duration-150", dim && "opacity-55")} aria-busy={dim || undefined}>
        <Change label="Net APY" from={apyAt(b.leverage)} to={a ? apyAt(a.leverage) : undefined} tone={netAfter >= 0 ? "up" : "down"} />
        <Change label="Break-even borrow" from={beAt(b.leverage)} to={a ? beAt(a.leverage) : undefined} />
        <Change label="Liquidation if rate hits" from={fmtLiq(b.liquidationPrice, 4)} to={a ? fmtLiq(a.liquidationPrice, 4) : undefined} tone={riskTone} />
        <Change label="LTV" from={fmtPct(b.ltv, 1)} to={a ? fmtPct(a.ltv, 1) : undefined} />
        <Change label="Health" from={fmtHealth(b.healthFactor)} to={a ? fmtHealth(a.healthFactor) : undefined} tone={riskTone} />
        <Change label="Debt" from={fmtUsd(usd(before.debt))} to={after ? fmtUsd(usd(after.debt)) : undefined} />
        <Stat className="col-span-2"
          label={
            <FeesLabel
              parts={[
                ["Swap", swapCost === null ? "—" : fmtUsd(usd(swapCost > 0n ? swapCost : 0n), { cents: true })],
                ...(skateFee !== undefined ? [["skate9", skateFee === null ? "—" : fmtUsd(usd(skateFee), { cents: true })] as [string, string]] : []),
              ]}
            />
          }
          value={swapCost === null || skateFee === null ? "—" : fmtUsd(usd((swapCost > 0n ? swapCost : 0n) + (skateFee ?? 0n)), { cents: true })}
        />
      </dl>
    </div>
  );
}
