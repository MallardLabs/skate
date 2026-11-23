import { marketLabel, toHuman } from "@skate/sdk";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ChevronDown, CircleAlert, Layers, Loader2, Timer, TriangleAlert } from "lucide-react";
import type { ReactNode, Ref, SVGProps } from "react";
import { cn } from "../../lib/cn";
import { netApy } from "../../lib/earn";
import { fmtLev, fmtPct, fmtPrice, fmtUsd } from "../../lib/format";
import { marketReadNotice, useMarketReads } from "../../lib/skate";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { FeeRiseNotice, FrozenPriceNotice } from "../MarketNotices";
import { fmtUnits } from "../portfolio/fmt";
import { DepositTile } from "../trade/DepositTile";
import { fmtLevShort } from "../trade/lib";
import { ElsewhereNotice, TradeSettings } from "../trade/TradeForm";
import { frozenNoticeSays, type Trade } from "../trade/useTrade";
import { ActionButton, AnimatedNumber, AssetMark, Notice, Skeleton } from "../ui";
import { fmtApy } from "./fmt";
import { RateNotice } from "./RateNotice";

const SpinIcon = ({ width, height, className }: SVGProps<SVGSVGElement>) => (
  <Loader2 width={width} height={height} className={cn(className, "animate-spin")} />
);

/** Earn's main view: market, deposit, leverage, what the loop earns, and the button. */
export function EarnForm({
  t,
  yieldApy,
  pillRef,
  onPick,
  onSubmit,
  onShowTx,
}: {
  t: Trade;
  yieldApy: number;
  pillRef: Ref<HTMLButtonElement>;
  onPick: () => void;
  onSubmit: () => void;
  onShowTx: () => void;
}) {
  const sym = t.market.symbol;
  const existingLev = t.existingMetrics && Number.isFinite(t.existingMetrics.leverage) ? t.existingMetrics.leverage : undefined;
  // Loan-token amounts in dollars, at the market's loan decimals (D-07).
  const usd = (raw: bigint) => toHuman(raw, t.market.loan.decimals);
  const liquidityUsd = t.snap ? usd(t.snap.liquidity) : 0;
  // This market alone may have no price, or a read that failed (2026-10-29 final F-01).
  const read = marketReadNotice(t.market, useMarketReads().data);

  return (
    <div className="flex flex-col gap-2">
      <h2 className="sr-only">Open a yield loop</h2>
      <div className="flex items-center justify-between gap-3 pb-2">
        <button
          ref={pillRef}
          type="button"
          onClick={onPick}
          className="flex h-10 min-w-0 items-center gap-2.5 rounded-full border border-line bg-raised py-[5px] pr-3.5 pl-[5px] transition-colors hover:bg-chip"
        >
          <AssetMark symbol={sym} size={30} />
          <span className="truncate text-base font-semibold">{marketLabel(t.market)}</span>
          {t.snap ? (
            <span className="num text-sm font-medium text-ink-2">{fmtPrice(t.snap.priceUsd, 4)}</span>
          ) : (
            <Skeleton className="h-4 w-14" />
          )}
          <ChevronDown width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
          <span className="sr-only">, change market</span>
        </button>
        <TradeSettings t={t} />
      </div>

      {t.snapsError ? (
        <Notice tone="danger" icon={CircleAlert} lead="Couldn't reach the network. Retrying." />
      ) : (
        read && <Notice tone="danger" icon={CircleAlert} lead={read.lead} body={read.body} />
      )}
      {t.snap && <FrozenPriceNotice snap={t.snap} mode="open" />}
      {t.snap && <FeeRiseNotice snap={t.snap} />}
      {t.gate.opens && <Notice icon={Timer} lead={t.gate.opens} />}
      {t.elsewhere && <ElsewhereNotice view={t.elsewhere} />}
      {existingLev !== undefined && (
        <Notice
          icon={Layers}
          lead={`Adds to your ${Number(existingLev.toFixed(1))}× loop`}
          trail={
            <Link to="/portfolio" search={{ m: sym }} className="flex items-center gap-1 text-[13px] leading-snug font-semibold text-ink hover:underline">
              Manage
              <ArrowRight width={14} height={14} aria-hidden className="text-ink-2" />
            </Link>
          }
        />
      )}
      {t.runner.running && (
        <Notice
          icon={SpinIcon}
          lead="Transaction in progress"
          trail={
            <button type="button" onClick={onShowTx} className="flex items-center gap-1 text-[13px] leading-snug font-semibold text-ink hover:underline">
              View
              <ArrowRight width={14} height={14} aria-hidden className="text-ink-2" />
            </button>
          }
        />
      )}

      <DepositTile t={t} />

      <div className="flex flex-col items-center gap-5 px-2 pt-[22px] pb-3.5">
        <LeverageReadout value={t.lev} />
        <LeverageRuler
          className="w-full"
          value={t.lev}
          onChange={t.setLev}
          min={1.1}
          max={t.limits.recommendedMax}
          now={existingLev}
          valueText={`${t.lev.toFixed(2)} times${t.liqDistance !== null ? `. Liquidates after a ${fmtPct(t.liqDistance, 1)} drop` : ""}`}
        />
      </div>

      {t.snap && <RateNotice yieldApy={yieldApy} borrowApy={t.snap.borrowApy} lev={t.lev} />}
      {/* A stale price is already the frozen-price notice above: one notice, not two. */}
      {t.problem && !frozenNoticeSays(t.problem, t.snap) ? (
        <Notice tone="danger" icon={CircleAlert} lead={t.problem.lead} body={t.problem.body} defaultOpen />
      ) : (
        t.plan && t.snap && <Summary t={t} apy={netApy(yieldApy, t.snap.borrowApy, t.lev)} />
      )}
      {t.liquidityShort && !t.problem && (
        <Notice tone="danger" icon={TriangleAlert} lead={`Only ${fmtUsd(liquidityUsd, { cents: liquidityUsd < 100 })} left to borrow`} />
      )}

      <div className="flex flex-col gap-2.5 pt-2">
        <ActionButton
          chainId={t.chainId}
          label={t.existingMetrics ? `Increase to ${fmtLev(t.lev)}` : `Loop ${fmtLevShort(t.lev)}`}
          disabledReason={t.disabledReason}
          running={t.runner.running}
          onClick={onSubmit}
        />
      </div>
    </div>
  );
}

function Row({ k, children, sub, className }: { k: ReactNode; children: ReactNode; sub?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-w-0 items-center justify-between gap-3 text-sm", className)}>
      <dt className="shrink-0 font-medium text-ink-2">{k}</dt>
      <dd className="flex min-w-0 items-center gap-1.5">
        <span className="num truncate font-semibold">{children}</span>
        {sub && <span className="num shrink-0 font-medium text-ink-3">{sub}</span>}
      </dd>
    </div>
  );
}

/** What the loop earns a year, what you'd hold, and where it liquidates. */
function Summary({ t, apy }: { t: Trade; apy: number }) {
  const p = t.plan!;
  const met = p.preview.metrics;
  const dec = t.market.collateral.decimals;
  const sym = t.market.symbol;
  const yearly = apy * t.equityUsd;
  return (
    <dl
      aria-busy={!t.planCurrent}
      className={cn(
        "flex flex-col gap-3 rounded-tile border border-line px-4 pt-[15px] pb-4 transition-opacity duration-150",
        !t.planCurrent && "opacity-55",
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
        <dt className="shrink-0 font-medium text-ink-2">Earn</dt>
        <dd className="flex min-w-0 items-baseline gap-1.5">
          <AnimatedNumber value={apy} format={fmtApy} className={cn("display text-xl", apy >= 0 ? "text-up" : "text-down")} />
          <span className="num shrink-0 font-medium text-ink-3">
            <AnimatedNumber value={yearly} format={(n) => `${fmtUsd(n, { cents: Math.abs(n) < 10 })}/yr`} />
          </span>
        </dd>
      </div>
      <Row k="Position" sub={fmtUsd(toHuman(met.collateralValue, t.market.loan.decimals), { cents: false })} className="max-sm:hidden">
        {fmtUnits(p.preview.collateral, dec)} {sym}
      </Row>
      {/* The oracle is the issuer's exchange rate, not the pool: only the rate itself falling liquidates. */}
      <Row k="Liquidation" sub={met.distanceToLiquidation !== null ? `−${(met.distanceToLiquidation * 100).toFixed(1)}%` : undefined}>
        {met.liquidationPrice !== null ? `if rate hits ${fmtPrice(met.liquidationPrice, 4)}` : "None"}
      </Row>
    </dl>
  );
}
