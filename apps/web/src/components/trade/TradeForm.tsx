import { marketLabel, toHuman } from "@skate/sdk";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ArrowRightLeft, ChevronDown, ChevronRight, ChevronsUpDown, CircleAlert, Layers, Loader2, Settings as Gear, Timer, Zap } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useRef, useState, type ReactNode, type Ref, type SVGProps } from "react";
import { cn } from "../../lib/cn";
import { fmtLev, fmtPct, fmtPrice, fmtToken, fmtUsd } from "../../lib/format";
import { marketReadNotice, placeOf, useMarketReads, type PositionView } from "../../lib/skate";
import { introAnimate } from "../intro/engine";
import { useIntroEffect, useIntroStage } from "../intro/hooks";
import { rise, T } from "../intro/timeline";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { FeeRiseNotice, FrozenPriceNotice, MarketHoursChip } from "../MarketNotices";
import { ActionButton, AssetMark, IconButton, Notice, Popover, Segmented, Skeleton, Toggle } from "../ui";
import { DepositTile } from "./DepositTile";
import { fmtLevShort, fmtPct0, type CostCompare } from "./lib";
import { frozenNoticeSays, SLIPPAGE, type Trade } from "./useTrade";

const SpinIcon = ({ width, height, className }: SVGProps<SVGSVGElement>) => (
  <Loader2 width={width} height={height} className={cn(className, "animate-spin")} />
);

/** The widget's main view: market, deposit, leverage, what you'd get, and the button. */
export function TradeForm({
  t,
  cmp,
  pillRef,
  onPick,
  onSubmit,
  onShowTx,
  onCompare,
}: {
  t: Trade;
  cmp: CostCompare | null;
  pillRef: Ref<HTMLButtonElement>;
  onPick: () => void;
  onSubmit: () => void;
  onShowTx: () => void;
  onCompare: () => void;
}) {
  const sym = t.market.symbol;
  const existingLev = t.existingMetrics && Number.isFinite(t.existingMetrics.leverage) ? t.existingMetrics.leverage : undefined;
  // This market alone may have no price, or a read that failed (2026-10-29 final F-01).
  const read = marketReadNotice(t.market, useMarketReads().data);

  // First load: market, deposit, readout, ruler and button rise in turn behind the card.
  const intro = useIntroStage();
  const rows = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLSpanElement>(null), useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)] as const;
  useIntroEffect(intro, () =>
    rows.map((r, i) => introAnimate(r.current, rise(10), { at: T.rows.start + i * T.rows.stagger, dur: T.rows.dur })),
  );

  return (
    <div className="flex flex-col gap-2">
      <h2 className="sr-only">Open a leveraged long</h2>
      <div ref={rows[0]} className="flex items-center justify-between gap-3 pb-2">
        <button
          ref={pillRef}
          type="button"
          onClick={onPick}
          className="flex h-10 min-w-0 items-center gap-2.5 rounded-full border border-line bg-raised py-[5px] pr-3.5 pl-[5px] transition-colors hover:bg-chip"
        >
          <AssetMark symbol={sym} size={30} />
          <span className="truncate text-base font-semibold">{marketLabel(t.market)}</span>
          {t.snap ? (
            <span className="num text-sm font-medium text-ink-2">{fmtPrice(t.snap.priceUsd)}</span>
          ) : (
            <Skeleton className="h-4 w-14" />
          )}
          <MarketHoursChip symbol={sym} className="max-[379px]:hidden" />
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
          lead={`Adds to your ${Number(existingLev.toFixed(1))}× ${sym} position`}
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

      <div ref={rows[1]}>
        <DepositTile t={t} />
      </div>

      <div className="flex flex-col items-center gap-5 px-2 pt-[22px] pb-3.5">
        <LeverageReadout ref={rows[2]} value={t.lev} intro={intro} />
        <LeverageRuler
          ref={rows[3]}
          intro={intro}
          className="w-full"
          value={t.lev}
          onChange={t.setLev}
          min={1.1}
          max={t.limits.recommendedMax}
          now={existingLev}
          valueText={`${t.lev.toFixed(2)} times${t.liqDistance !== null ? `. Liquidates after a ${fmtPct(t.liqDistance, 1)} drop` : ""}`}
        />
      </div>

      {/* A stale price is already the frozen-price notice above: one notice, not two. */}
      {t.problem && !frozenNoticeSays(t.problem, t.snap) ? (
        <Notice tone="danger" icon={CircleAlert} lead={t.problem.lead} body={t.problem.body} defaultOpen />
      ) : (
        t.plan && t.snap && <Summary t={t} cmp={cmp} onCompare={onCompare} />
      )}

      {t.chunk && t.plan && !t.problem && <RouteRow t={t} />}
      <ChunkNotes t={t} />

      <div ref={rows[4]} className="flex flex-col gap-2.5 pt-2">
        <ActionButton
          chainId={t.chainId}
          label={t.existingMetrics ? `Increase to ${fmtLev(t.lev)}` : `Open ${fmtLevShort(t.lev)} long`}
          disabledReason={t.disabledReason}
          running={t.runner.running}
          onClick={onSubmit}
        />
      </div>
    </div>
  );
}

/**
 * One line under the trade about its chunks: when their fills would run, an order already filling, or why none are
 * offered (useTrade's `chunksHeld`: the calendar run out, a closure too long, the hours or the guard unread).
 */
export function ChunkNotes({ t }: { t: Pick<Trade, "chunk" | "route" | "gate" | "problem" | "orderLive" | "amountRaw" | "chunksHeld"> }) {
  return (
    <>
      {t.chunk && t.route === "chunks" && t.gate.fills && !t.problem && (
        <p className="flex items-center gap-2 px-1 py-1.5 text-[13px] font-medium text-ink-3">
          <Timer width={15} height={15} aria-hidden className="shrink-0 text-ink-3" />
          {t.gate.fills}
        </p>
      )}
      {t.orderLive && t.amountRaw > 0n && (
        <p className="flex items-center gap-2 px-1 py-1.5 text-[13px] font-medium text-ink-3">
          <Layers width={15} height={15} aria-hidden className="shrink-0 text-ink-3" />
          An order is already filling
        </p>
      )}
      {t.chunksHeld && (
        <p className="flex items-center gap-2 px-1 py-1.5 text-[13px] font-medium text-ink-3">
          <Layers width={15} height={15} aria-hidden className="shrink-0 text-ink-3" />
          {t.chunksHeld}
        </p>
      )}
    </>
  );
}

/**
 * Another holder (the wallet, an older account) has its own position in this market: this trade doesn't touch it, and
 * Portfolio moves or closes it.
 */
export function ElsewhereNotice({ view }: { view: PositionView }) {
  return (
    <Notice
      icon={ArrowRightLeft}
      lead={`You also hold ${marketLabel(view.market)} in ${placeOf(view.role)}`}
      body="This trade goes to your skate9 account."
      trail={
        <Link to="/portfolio" search={{ m: view.key }} className="flex items-center gap-1 text-[13px] leading-snug font-semibold text-ink hover:underline">
          Manage
          <ArrowRight width={14} height={14} aria-hidden className="text-ink-2" />
        </Link>
      }
    />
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

function Summary({ t, cmp, onCompare }: { t: Trade; cmp: CostCompare | null; onCompare: () => void }) {
  const p = t.plan!;
  const snap = t.snap!;
  const met = p.preview.metrics;
  const dec = t.market.collateral.decimals;
  const sym = t.market.symbol;
  const before = t.existingMetrics && t.existing ? t.existing.collateral : null;
  const usd = (raw: bigint) => toHuman(raw, t.market.loan.decimals);
  return (
    <dl
      aria-busy={!t.planCurrent}
      className={cn(
        "flex flex-col gap-3 rounded-tile border border-line px-4 py-3.5 transition-opacity duration-150",
        !t.planCurrent && "opacity-55",
      )}
    >
      <Row k="Long" sub={fmtUsd(usd(met.collateralValue), { cents: false })}>
        {before !== null && (
          <>
            {fmtToken(before, dec, 2)}
            <span aria-hidden> → </span>
            <span className="sr-only"> to </span>
          </>
        )}
        {fmtToken(p.preview.collateral, dec, 2)} {sym}
      </Row>
      <Row
        k="Liquidation"
        sub={met.distanceToLiquidation !== null ? `−${Math.round(met.distanceToLiquidation * 100)}%` : undefined}
      >
        {met.liquidationPrice !== null ? fmtPrice(met.liquidationPrice) : "None"}
      </Row>
      {(snap.trims || snap.trimsUnknown) && !t.trimsOff && met.liquidationPrice !== null && <TrimsRow snap={snap} liq={met.liquidationPrice} lltv={t.lltv} />}
      {/* What the market can still lend: on Base's mirror of mainnet, often less than a trade needs. A plain fact, not a
          warning: the button says the rest. */}
      <Row k="Borrowable" sub={t.liquidityShort ? `you need ${fmtUsd(usd(p.args.borrowAssets), { cents: false })}` : undefined}>
        {fmtUsd(usd(snap.liquidity), { compact: true, cents: usd(snap.liquidity) < 100 })}
      </Row>
      <Row k="Borrow APY" className="lg:hidden">
        {fmtPct(snap.borrowApy)}
      </Row>
      <Row k="Fees" className="lg:hidden" sub={fmtPct((snap.swapFeeBps + t.tradeFeeBps) / 10_000)}>
        {fmtUsd(usd(p.args.borrowAssets + p.args.equityLoan) * (snap.swapFeeBps / 10_000) + usd(p.preview.skateFee ?? 0n), { cents: true })}
      </Row>
      {cmp && (
        <div className="flex items-center justify-between gap-3 text-sm lg:hidden">
          <dt className="font-medium text-ink-2">vs. perps</dt>
          <dd>
            <button
              type="button"
              onClick={onCompare}
              className={cn("inline-flex items-center gap-0.5 font-semibold hover:underline", cmp.save > 0 ? "text-up" : "text-ink-2")}
            >
              {cmp.save > 0 ? `${fmtPct0(cmp.save)} cheaper` : `${fmtPct0(-cmp.save)} pricier`}
              <ChevronRight width={15} height={15} aria-hidden />
            </button>
          </dd>
        </div>
      )}
    </dl>
  );
}

/**
 * One trade now, or chunks: one quiet row under the summary (the chosen "One row" design). Chunks are preselected when
 * they're offered; tap the row to switch. When the pool can't take the trade at once, only chunks are shown and the
 * row doesn't switch.
 */
function RouteRow({ t }: { t: Trade }) {
  const c = t.chunk!;
  const chunks = t.route === "chunks";
  const saving = toHuman(c.saving, t.market.loan.decimals);
  const impact = (bps: number) => `${(bps / 100).toFixed(2)}% impact`;
  const body = (
    <AnimatePresence mode="popLayout" initial={false}>
      <m.span
        key={t.route}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -8 }}
        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
        className="flex w-full items-center justify-between gap-3"
      >
        <span className="flex min-w-0 items-center gap-2">
          {chunks ? <Layers width={15} height={15} aria-hidden className="shrink-0 text-ink-2" /> : <Zap width={15} height={15} aria-hidden className="shrink-0 text-ink-2" />}
          <span className="text-sm font-semibold text-ink">{chunks ? `${c.chunks} chunks` : "Now"}</span>
          {chunks && <span className="num text-[13px] font-medium text-ink-3">{c.minutes} min</span>}
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {chunks && !t.tooBig && saving >= 1 ? (
            <span className="num text-sm font-semibold text-up">Save {fmtUsd(saving, { cents: saving < 10 })}</span>
          ) : (
            <span className="num text-[13px] font-medium text-ink-3">{impact(chunks ? c.chunkDeviationBps : c.singleDeviationBps)}</span>
          )}
          {!t.tooBig && <ChevronsUpDown width={16} height={16} aria-hidden className="text-ink-3" />}
        </span>
      </m.span>
    </AnimatePresence>
  );
  if (t.tooBig) return <div className="flex items-center px-1 py-1.5">{body}</div>;
  return (
    <button
      type="button"
      onClick={() => t.setRoute(chunks ? "now" : "chunks")}
      aria-label={chunks ? `${c.chunks} chunks over about ${c.minutes} minutes. Switch to one trade now` : "One trade now. Switch to chunks"}
      className="-mx-1 flex items-center rounded-xl px-2 py-1.5 transition-colors hover:bg-chip"
    >
      {body}
    </button>
  );
}

/**
 * Where gentle trims start: the liquidation price scaled up from the liquidation line to the trim line. Unknown when
 * the snapshot couldn't read the trims: they may still act (2026-10-29 final F-03).
 */
export function TrimsRow({ snap, liq, lltv }: { snap: Pick<NonNullable<Trade["snap"]>, "trims" | "priceUsd">; liq: number; lltv: number }) {
  if (!snap.trims) return <Row k="Trims from">Unknown</Row>;
  const at = (liq * lltv) / (Number(snap.trims.preLltv) / 1e18);
  const drop = snap.priceUsd > 0 ? 1 - at / snap.priceUsd : null;
  return (
    <Row k="Trims from" sub={drop !== null ? `−${Math.round(drop * 100)}%` : undefined}>
      {fmtPrice(at)}
    </Row>
  );
}

/** Gear → max slippage and unlimited approval. */
export function TradeSettings({ t }: { t: Trade }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <IconButton
        icon={Gear}
        label="Trade settings"
        active={open}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
        className="size-9"
      />
      <Popover open={open} onClose={() => setOpen(false)} className="w-[300px] max-w-[calc(100vw-56px)] p-4">
        <div role="dialog" aria-label="Trade settings">
          <div className="flex items-center justify-between text-sm font-semibold">
            <span>Max slippage</span>
            <span className="num text-ink-2">{(t.slip / 100).toFixed(1)}%</span>
          </div>
          <Segmented
            label="Max slippage"
            size="sm"
            stretch
            value={t.slip}
            onChange={t.setSlip}
            className="mt-3.5"
            options={SLIPPAGE.map((b) => ({ value: b, label: `${(b / 100).toFixed(1)}%` }))}
          />
          <p className="mt-2.5 text-xs text-ink-3">Capped at 2% of your equity at any leverage.</p>
          <div className="my-3.5 h-px bg-line" />
          <div className="flex items-center justify-between gap-3">
            <span className="text-[13px] font-medium text-ink-2">Unlimited approval</span>
            <Toggle checked={t.unlimited} onChange={t.setUnlimited} label="Unlimited approval" />
          </div>
        </div>
      </Popover>
    </div>
  );
}
