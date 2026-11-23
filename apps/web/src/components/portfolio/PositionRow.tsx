import { marketKey, marketLabel, toHuman, type PositionMetrics } from "@skate/sdk";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { memo, useCallback, useId, useState, type ReactNode } from "react";
import type { Hash } from "viem";
import { cn } from "../../lib/cn";
import { heldFor, netApy } from "../../lib/earn";
import { fmtLev, fmtPrice, fmtUsd } from "../../lib/format";
import { pnlFrom, type PnlStatus, type PnlTone } from "../../lib/pnl";
import { canAdd, isYieldMarket, placeOf, type PositionView } from "../../lib/skate";
import { useNativeYield } from "../../lib/yields";
import { fmtApy } from "../earn/fmt";
import type { ShareData } from "../ShareSheet";
import { AssetMark, Notice, Skeleton } from "../ui";
import { RateNotice } from "../earn/RateNotice";
import { fmtAmount, fmtUnits, isDanger, isLoopDanger, isWarn, PNL_TEXT, pnlPctText, pnlUsdText } from "./fmt";
import { ManagePanel, type ManageTab } from "./ManagePanel";
import { MoveNudge } from "./MoveNudge";
import { MoveStrip, TrimNote } from "./MoveStrip";
import { OrderStrip } from "./OrderStrip";

function Col({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-end gap-[3px]", className)}>
      <dt className="text-xs leading-4 font-medium text-ink-3">{label}</dt>
      <dd className="num flex items-baseline gap-1.5 leading-[19px] whitespace-nowrap">{children}</dd>
    </div>
  );
}

function TokenMark({ symbol, danger }: { symbol: string; danger: boolean }) {
  if (!danger) return <AssetMark symbol={symbol} size={40} />;
  return (
    <span className="flex size-10 shrink-0 items-center justify-center rounded-full border-[1.5px] border-down">
      <AssetMark symbol={symbol} size={31} />
    </span>
  );
}

const pctOff = (d: number) => (d < 0.005 ? "<1%" : `${Math.round(d * 100)}%`);
/** A loop's thin buffer reads to a tenth: "12.6%". */
const pctOff1 = (d: number) => `${(d * 100).toFixed(1)}%`;
/** The P&L percentage beside the dollars: a softer green or red, neutral when flat. */
const PCT_TEXT: Record<PnlTone, string> = { up: "text-up/70 light:text-up", down: "text-down/70 light:text-down", flat: "text-ink-2" };

/** Net APY of an open loop at its current leverage, on today's rates. */
function LoopApy({ symbol, borrowApy, leverage }: { symbol: string; borrowApy: number; leverage: number }) {
  const { apy } = useNativeYield(symbol);
  return <>{Number.isFinite(leverage) ? fmtApy(netApy(apy, borrowApy, leverage)) : "—"}</>;
}

/** The borrow-rate warning for an open loop, when its rate is at or near break-even. */
function LoopRateNotice({ symbol, borrowApy, leverage, trail }: { symbol: string; borrowApy: number; leverage: number; trail: ReactNode }) {
  const { apy } = useNativeYield(symbol);
  if (!Number.isFinite(leverage)) return null;
  return <RateNotice yieldApy={apy} borrowApy={borrowApy} lev={leverage} trail={trail} className="mt-3.5" />;
}

/**
 * One open position: symbol, leverage, equity, P&L and liquidation, with the manage panel underneath when expanded.
 * A yield loop shows its net APY and what it has earned instead. A position held anywhere but the current skate9
 * account (the wallet, an older account) is its own row, which says where it is. Memoised: dragging a slider in one
 * row doesn't re-render the others.
 */
export const PositionRow = memo(function PositionRow({
  view,
  metrics,
  open,
  locked,
  pnlStatus,
  basisUsd,
  openedAt,
  onToggle,
  onBusy,
  onClosed,
  onShare,
}: {
  view: PositionView;
  metrics: PositionMetrics;
  /** Expanded. */
  open: boolean;
  /** A transaction is running in this row: it stays open. */
  locked: boolean;
  pnlStatus: PnlStatus;
  basisUsd: number | null;
  openedAt?: number;
  /** Called with the row's key (view.key). */
  onToggle: (key: string, forceOpen?: boolean) => void;
  onBusy: (key: string, busy: boolean) => void;
  onClosed: (key: string, hash: Hash, chainId: number) => void;
  onShare: (data: ShareData) => void;
}) {
  const { market, snap, position } = view;
  const sym = market.symbol;
  const key = view.key;
  const current = canAdd(view);
  const loop = isYieldMarket(sym);
  const label = marketLabel(market);
  const panelId = useId();
  const [tab, setTab] = useState<ManageTab>("leverage");
  // The market the Move tab starts on: a nudge's suggestion.
  const [moveTo, setMoveTo] = useState<string | null>(null);

  const equityUsd = toHuman(metrics.equity, market.loan.decimals);
  const pnl = pnlFrom(equityUsd, { status: pnlStatus, basisUsd });
  const dist = metrics.distanceToLiquidation;
  // A loop's oracle is the issuer's exchange rate, so only its health says it's close, never a price distance.
  const danger = loop ? isLoopDanger(metrics.healthFactor) : isDanger(metrics.healthFactor, dist);

  const toggle = () => !locked && onToggle(key);
  const reduceRisk = () => {
    setTab("leverage");
    if (!open) onToggle(key, true);
  };
  const openMove = useCallback(
    (to?: string) => {
      setMoveTo(to ?? null);
      setTab("move");
      if (!open) onToggle(key, true);
    },
    [open, onToggle, key],
  );
  // The move landed: the position is the account's on its new market now, whose row opens.
  const moved = useCallback((to: string) => onToggle(to, true), [onToggle]);
  const reportBusy = useCallback((b: boolean) => onBusy(key, b), [onBusy, key]);
  const reportClosed = useCallback((h: Hash, c: number) => onClosed(key, h, c), [onClosed, key]);
  const pnlUsd = pnl?.usd ?? null;
  const pnlPct = pnl?.pct ?? null;
  const share = useCallback(
    () => onShare({ symbol: sym, leverage: metrics.leverage, pnlPct, pnlUsd, price: snap.priceUsd, openedAt }),
    [onShare, sym, metrics.leverage, pnlPct, pnlUsd, snap.priceUsd, openedAt],
  );

  const pnlValue =
    pnlStatus === "loading" ? (
      <Skeleton className="h-[18px] w-20 self-center" />
    ) : pnl ? (
      <>
        <span className={cn("text-[15px] font-semibold", PNL_TEXT[pnl.tone])}>{pnlUsdText(pnl.usd, pnl.tone)}</span>
        {pnl.pct !== null && <span className={cn("text-[13px] font-medium", PCT_TEXT[pnl.tone])}>{pnlPctText(pnl.pct, pnl.tone)}</span>}
      </>
    ) : (
      <span className="text-[15px] font-semibold text-ink-3" title="Needs historical prices from the RPC">
        —
      </span>
    );
  // A loop's P&L is what it has earned, over how long it has been open.
  const earnedValue =
    pnlStatus !== "loading" && pnl ? (
      <>
        <span className={cn("text-[15px] font-semibold", PNL_TEXT[pnl.tone])}>{pnlUsdText(pnl.usd, pnl.tone)}</span>
        {openedAt !== undefined && <span className="text-[13px] font-medium text-ink-3">{heldFor(openedAt)}</span>}
      </>
    ) : (
      pnlValue
    );
  const liqValue = (
    <>
      <span className={cn("text-[15px] font-semibold", danger && "text-down")}>
        {metrics.liquidationPrice === null ? "None" : fmtPrice(metrics.liquidationPrice, loop ? 4 : undefined)}
      </span>
      {dist !== null && (
        <span className={cn("text-[13px] font-medium", (loop ? danger : isWarn(dist)) ? "text-down" : "text-ink-3")}>
          −{loop ? pctOff1(Math.max(dist, 0)) : pctOff(Math.max(dist, 0))}
        </span>
      )}
    </>
  );

  const dangerLead =
    metrics.healthFactor < 1
      ? "Can be liquidated now"
      : dist !== null && !loop
        ? `${pctOff(Math.max(dist, 0))} from liquidation`
        : "Close to liquidation";
  const reduceButton = (
    <button
      type="button"
      onClick={reduceRisk}
      className="-my-[5px] h-7 rounded-full bg-ink px-3 text-xs font-semibold text-void transition-colors hover:bg-ink/90"
    >
      Reduce risk
    </button>
  );

  return (
    <article
      role="article"
      aria-label={current ? `${label} position` : `${label} position in ${placeOf(view.role)}`}
      className={cn("rounded-[24px] border bg-panel px-4 py-4 sm:px-5 sm:py-[18px]", danger ? "border-down/30" : "border-line")}
    >
      {/* The chevron is the accessible control; the whole head is a mouse shortcut for it. */}
      <div className={cn("flex items-center gap-3 sm:gap-4", !locked && "cursor-pointer")} onClick={toggle}>
        <TokenMark symbol={sym} danger={danger} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-base leading-[21px] font-semibold">{label}</h3>
            <span className="num shrink-0 text-[13px] font-semibold text-ink-2">{fmtLev(metrics.leverage)}</span>
          </div>
          <p className="num mt-[3px] truncate text-[13px] leading-[17px] font-medium text-ink-3">
            {(loop ? fmtUnits : fmtAmount)(position.collateral, market.collateral.decimals)} {sym}
            {!current && <span className="ml-2">In {placeOf(view.role)}</span>}
          </p>
        </div>

        {loop ? (
          <dl className="hidden items-start gap-4 sm:flex">
            <Col label="Net APY" className="min-w-[64px]">
              <span className="text-[15px] font-semibold">
                <LoopApy symbol={sym} borrowApy={snap.borrowApy} leverage={metrics.leverage} />
              </span>
            </Col>
            <Col label="Equity" className="min-w-[80px]">
              <span className="text-[15px] font-semibold">{fmtUsd(equityUsd, { cents: true })}</span>
            </Col>
            <Col label="Earned" className="min-w-[120px]">
              {earnedValue}
            </Col>
            <Col label="Liquidation rate" className="hidden min-w-[104px] md:flex">
              {liqValue}
            </Col>
          </dl>
        ) : (
          <dl className="hidden items-start gap-4 sm:flex">
            <Col label="Equity" className="min-w-[104px]">
              <span className="text-[15px] font-semibold">{fmtUsd(equityUsd, { cents: true })}</span>
            </Col>
            <Col label="P&L" className="min-w-[120px]">
              {pnlValue}
            </Col>
            <Col label="Liquidation" className="hidden min-w-[104px] md:flex">
              {liqValue}
            </Col>
          </dl>
        )}

        {/* Phones: equity over P&L (a loop: what it has earned); liquidation moves into the panel's stats. */}
        <dl className="flex shrink-0 flex-col items-end gap-0.5 sm:hidden">
          <dt className="sr-only">Equity</dt>
          <dd className="num text-[15px] font-semibold">{fmtUsd(equityUsd, { cents: true })}</dd>
          <dt className="sr-only">{loop ? "Earned" : "P&L"}</dt>
          <dd className="num text-[13px] font-medium">
            {pnlStatus === "loading" ? (
              <Skeleton className="h-4 w-12" />
            ) : pnl ? (
              <span className={PNL_TEXT[pnl.tone]}>{pnl.pct !== null && !loop ? pnlPctText(pnl.pct, pnl.tone) : pnlUsdText(pnl.usd, pnl.tone)}</span>
            ) : (
              <span className="text-ink-3">—</span>
            )}
          </dd>
        </dl>

        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`Manage ${label}`}
          disabled={locked}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-raised text-ink-2 transition-colors hover:bg-chip hover:text-ink disabled:cursor-default disabled:opacity-40"
        >
          <ChevronDown width={16} height={16} aria-hidden className={cn("transition-transform duration-200", open && "rotate-180")} />
        </button>
      </div>

      {danger ? (
        <Notice tone="danger" icon={TriangleAlert} lead={dangerLead} className="mt-3.5" trail={reduceButton} />
      ) : (
        loop && <LoopRateNotice symbol={sym} borrowApy={snap.borrowApy} leverage={metrics.leverage} trail={reduceButton} />
      )}
      {current && <OrderStrip marketKey={marketKey(market)} />}
      <MoveNudge view={view} onMove={openMove} />
      <MoveStrip view={view} onOtherMarket={openMove} />
      <TrimNote view={view} />

      <AnimatePresence initial={false}>
        {open && (
          <m.div
            key="panel"
            id={panelId}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
            // Bleed so the ruler's end labels and focus rings aren't clipped while the height animates.
            className="-mx-2 overflow-hidden px-2"
          >
            <div className="pt-5">
              <div aria-hidden className="h-px bg-line" />
              <div className="pt-5 pb-1">
                <ManagePanel
                  view={view}
                  metrics={metrics}
                  tab={tab}
                  onTab={setTab}
                  onBusy={reportBusy}
                  onClosed={reportClosed}
                  onShare={share}
                  moveTo={moveTo}
                  onMoved={moved}
                />
              </div>
            </div>
          </m.div>
        )}
      </AnimatePresence>
    </article>
  );
});
