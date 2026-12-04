import { toHuman, type MarketSnapshot, type PositionMetrics } from "@skate/sdk";
import { Share2 } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { snapBorrowApr } from "../../lib/compare";
import { fmtPct, fmtUsd } from "../../lib/format";
import { PayoffChart } from "../PayoffChart";
import { FeesLabel, Stat } from "../ui";
import { fmtHealth, fmtLiq, isDanger } from "./fmt";

export interface PositionShape {
  metrics: PositionMetrics;
  /** Raw USDG. */
  debt: bigint;
}

const perYear = (n: number) => `${fmtUsd(n, { cents: n > 0 && n < 10 })}/yr`;

/** Before → after, or just the value when nothing changes. */
export function Change({ label, from, to, tone }: { label: string; from: string; to?: string; tone?: "up" | "down" }) {
  const changed = to !== undefined && to !== from;
  return <Stat label={label} from={changed ? from : undefined} value={changed ? to : from} tone={tone} />;
}

/** Legend entry: a short line swatch, solid for the previewed change and faint for now. */
export function Key({ solid, children }: { solid?: boolean; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className={cn("h-0.5 w-3 rounded-full", solid ? "bg-ink" : "bg-ink/25")} />
      {children}
    </span>
  );
}

/**
 * Right half of the manage panel: the payoff chart (with the current leverage as a faint "Now" line while a change is
 * previewed) and the before → after stats.
 */
export interface PreviewProps {
  snap: MarketSnapshot;
  chart: { leverage: number; liqPrice: number | null; equityUsd: number; ghost?: number };
  before: PositionShape;
  after: PositionShape | null;
  swapCost: bigint | null;
  /** skate9's fee on this action in USDG (null while it's planned); undefined where the position pays none. */
  skateFee?: bigint | null;
  /** Trims act on this position (trimsOn): where they start shows instead of the health. */
  trims?: boolean;
  dim?: boolean;
  onShare: () => void;
}

/** Where gentle trims start, from the liquidation price: scaled up from the liquidation line to the trim line. */
const trimFrom = (liq: number | null, snap: PreviewProps["snap"]) =>
  liq === null || !snap.trims ? null : (liq * (Number(snap.market.params.lltv) / 1e18)) / (Number(snap.trims.preLltv) / 1e18);

export function PayoffColumn({
  snap,
  chart,
  before,
  after,
  swapCost,
  skateFee,
  trims,
  dim,
  onShare,
}: PreviewProps) {
  const symbol = snap.market.symbol;
  // Loan-token amounts in dollars, at the market's loan decimals (D-07).
  const usd = (raw: bigint) => toHuman(raw, snap.market.loan.decimals);
  const apr = snapBorrowApr(snap);
  const b = before.metrics;
  const a = after?.metrics;
  const ghost = chart.ghost !== undefined && Math.abs(chart.ghost - chart.leverage) >= 0.01 ? chart.ghost : undefined;
  const lev = Number.isFinite(chart.leverage) ? Math.min(chart.leverage, 50) : 50;
  const riskTone = a ? (isDanger(a.healthFactor, a.distanceToLiquidation) ? "down" : undefined) : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      <div className="flex items-center justify-between gap-3">
        <h4 className="text-[15px] font-semibold">Payoff</h4>
        <div className="flex items-center gap-3.5 text-xs font-medium text-ink-2">
          {ghost !== undefined && (
            <>
              <Key>Now</Key>
              <Key solid>After</Key>
            </>
          )}
          <button
            type="button"
            onClick={onShare}
            aria-label={`Share ${symbol} position`}
            className="hit-y pointer-coarse:relative -my-1 inline-flex h-7 items-center gap-1.5 rounded-full border border-line px-2.5 text-xs font-semibold text-ink-2 transition-colors hover:bg-raised hover:text-ink"
          >
            <Share2 width={13} height={13} aria-hidden />
            Share
          </button>
        </div>
      </div>

      <PayoffChart
        symbol={symbol}
        price={snap.priceUsd}
        equityUsd={chart.equityUsd}
        leverage={lev}
        liqPrice={chart.liqPrice}
        ghost={ghost !== undefined ? { leverage: Math.min(ghost, 50) } : undefined}
      />

      <div aria-hidden className="h-px bg-line" />

      <dl
        className={cn("grid grid-cols-2 gap-x-4 gap-y-3 transition-opacity duration-150", dim && "opacity-55")}
        aria-busy={dim || undefined}
      >
        <Change label="Liquidation" from={fmtLiq(b.liquidationPrice)} to={a ? fmtLiq(a.liquidationPrice) : undefined} tone={riskTone} />
        <Change label="LTV" from={fmtPct(b.ltv, 1)} to={a ? fmtPct(a.ltv, 1) : undefined} />
        {trims && snap.trims ? (
          <Change
            label="Trims from"
            from={fmtLiq(trimFrom(b.liquidationPrice, snap))}
            to={a ? fmtLiq(trimFrom(a.liquidationPrice, snap)) : undefined}
          />
        ) : (
          <Change label="Health" from={fmtHealth(b.healthFactor)} to={a ? fmtHealth(a.healthFactor) : undefined} tone={riskTone} />
        )}
        <Change label="Debt" from={fmtUsd(usd(before.debt))} to={after ? fmtUsd(usd(after.debt)) : undefined} />
        <Stat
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
        <Change label="Net cost" from={perYear(usd(before.debt) * apr)} to={after ? perYear(usd(after.debt) * apr) : undefined} />
      </dl>
    </div>
  );
}
