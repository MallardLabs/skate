import { marketLabel, toHuman } from "@skate/sdk";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ChevronDown, CircleAlert, Layers, Loader2, Timer, TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState, type Ref, type SVGProps } from "react";
import { cn } from "../../lib/cn";
import { netApy } from "../../lib/earn";
import { fmtPct, fmtPrice, fmtUsd } from "../../lib/format";
import { marketReadNotice, useMarketReads } from "../../lib/skate";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { FeeRiseNotice, FrozenPriceNotice } from "../MarketNotices";
import { DepositTile } from "../trade/DepositTile";
import { ElsewhereNotice, glance, TradeSettings } from "../trade/TradeForm";
import { Figure } from "../Figures";
import { frozenNoticeSays, type Trade } from "../trade/useTrade";
import { ActionButton, AnimatedNumber, AssetMark, Notice, Skeleton } from "../ui";
import { fmtApy, fmtYearly, fmtYearlyShort } from "./fmt";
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
  onReview,
  onShowTx,
}: {
  t: Trade;
  yieldApy: number;
  pillRef: Ref<HTMLButtonElement>;
  /** Opens the market picker; without it (desktop, where the strategy rail is) the market shows without one. */
  onPick?: () => void;
  onReview: () => void;
  onShowTx: () => void;
}) {
  const sym = t.market.symbol;
  const existingLev = t.existingMetrics && Number.isFinite(t.existingMetrics.leverage) ? t.existingMetrics.leverage : undefined;
  // Loan-token amounts in dollars, at the market's loan decimals (D-07).
  const usd = (raw: bigint) => toHuman(raw, t.market.loan.decimals);
  const liquidityUsd = t.snap ? usd(t.snap.liquidity) : 0;
  // This market alone may have no price, or a read that failed (2026-10-29 final F-01).
  const read = marketReadNotice(t.market, useMarketReads().data);
  const pill = (
    <>
      <AssetMark symbol={sym} size={30} />
      <span className="truncate text-base font-semibold">{marketLabel(t.market)}</span>
      {t.snap ? <span className="num text-sm font-medium text-ink-2">{fmtPrice(t.snap.priceUsd, 4)}</span> : <Skeleton className="h-4 w-14" />}
    </>
  );

  return (
    <div className="flex flex-col gap-2">
      <h2 className="sr-only">Open a yield loop</h2>
      <div className="flex items-center justify-between gap-3 pb-2">
        {onPick ? (
          <button
            ref={pillRef}
            type="button"
            onClick={onPick}
            className="flex h-10 min-w-0 items-center gap-2.5 rounded-full border border-line bg-raised py-[5px] pr-3.5 pl-[5px] transition-colors hover:bg-chip"
          >
            {pill}
            <ChevronDown width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
            <span className="sr-only">, change market</span>
          </button>
        ) : (
          <div className="flex h-10 min-w-0 items-center gap-2.5 rounded-full border border-line bg-raised py-[5px] pr-3.5 pl-[5px]">{pill}</div>
        )}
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
        t.plan && t.snap && <Glance t={t} apy={netApy(yieldApy, t.snap.borrowApy, t.lev)} />
      )}
      {t.liquidityShort && !t.problem && (
        <Notice tone="danger" icon={TriangleAlert} lead={`Only ${fmtUsd(liquidityUsd, { cents: liquidityUsd < 100 })} left to borrow`} />
      )}

      <div className="flex flex-col gap-2.5 pt-2">
        <ActionButton
          chainId={t.chainId}
          label="Review"
          disabledReason={t.disabledReason}
          running={t.runner.running}
          onClick={onReview}
        />
      </div>
    </div>
  );
}

/**
 * The yearly amount beside Net APY: in full while it fits the column, short ("$6.6M/yr") once it doesn't. An unseen
 * copy of the full amount, in the same font, measures it against the room the column leaves.
 */
function Yearly({ value }: { value: number }) {
  const probe = useRef<HTMLSpanElement>(null);
  const [short, setShort] = useState(false);
  const full = fmtYearly(value);
  useLayoutEffect(() => {
    const el = probe.current;
    const sub = el?.parentElement;
    const box = sub?.parentElement;
    if (!el || !sub || !box) return;
    const check = () => setShort(sub.getBoundingClientRect().left + el.getBoundingClientRect().width > box.getBoundingClientRect().right);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(box);
    return () => ro.disconnect();
  }, [full]);
  return (
    <>
      <AnimatedNumber value={value} format={short ? fmtYearlyShort : fmtYearly} />
      <span ref={probe} aria-hidden className="pointer-events-none invisible fixed top-0 left-0 whitespace-nowrap">
        {full}
      </span>
    </>
  );
}

/** Three numbers before acting (App v2): what the loop earns, where it liquidates, and health. The panel beside the card has the rest. */
function Glance({ t, apy }: { t: Trade; apy: number }) {
  const g = glance(t, true);
  const yearly = apy * t.equityUsd;
  return (
    <>
      <dl
        aria-busy={!t.planCurrent}
        className={cn("mt-1 grid grid-cols-3 border-t border-line px-1 pt-4 pb-3.5 transition-opacity duration-150", !t.planCurrent && "opacity-55")}
      >
        <Figure
          k="Net APY"
          tone={apy >= 0 ? "up" : "down"}
          sub={<Yearly value={yearly} />}
        >
          <AnimatedNumber value={apy} format={fmtApy} />
        </Figure>
        {/* The oracle is the issuer's exchange rate, not the pool: only the rate itself falling liquidates. */}
        <Figure k="Liquidation" sub={g.liqSub}>
          {g.liq}
        </Figure>
        <Figure k="Health" tone={g.healthLow ? "down" : undefined}>
          {g.health}
        </Figure>
      </dl>
    </>
  );
}
