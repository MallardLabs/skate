import { toHuman } from "@skate/sdk";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "../../lib/cn";
import { fmtLev, fmtPct, fmtToken, fmtTokenSized, fmtUsd } from "../../lib/format";
import { HairRow } from "../Figures";
import { ActionButton } from "../ui";
import { fmtLevShort } from "./lib";
import { glance } from "./TradeForm";
import type { Trade } from "./useTrade";
import { fmtApy } from "../earn/fmt";

/**
 * The step between the form and the wallet (App v2): what you get, what you borrow, where it liquidates and what it
 * costs, then the one button that signs. The numbers stay live: they follow the plan while you read.
 */
export function TradeReview({
  t,
  onBack,
  onSubmit,
  loop = false,
  apy,
}: {
  t: Trade;
  onBack: () => void;
  onSubmit: () => void;
  /** A yield loop (Earn): its net APY leads the rows. */
  loop?: boolean;
  apy?: number;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  const p = t.plan!;
  const snap = t.snap!;
  const g = glance(t, loop);
  const sym = t.market.symbol;
  const loan = t.market.loan;
  const borrowed = toHuman(g.borrow, loan.decimals);
  const deposit = `${fmtTokenSized(t.amountRaw, t.token?.decimals ?? loan.decimals)} ${t.token?.symbol ?? loan.symbol}`;
  const c = t.chunk;
  const label = t.existingMetrics ? `Increase to ${fmtLev(t.lev)}` : loop ? `Loop ${fmtLevShort(t.lev)}` : `Open ${fmtLevShort(t.lev)} long`;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-3 pb-1">
        <button
          type="button"
          aria-label="Back"
          onClick={onBack}
          className="hit pointer-coarse:relative flex size-9 shrink-0 items-center justify-center rounded-full bg-raised transition-colors hover:bg-chip"
        >
          <ArrowLeft width={18} height={18} aria-hidden />
        </button>
        <h2 ref={heading} tabIndex={-1} className="text-[17px] font-semibold outline-none">
          Review
        </h2>
      </div>
      <div aria-busy={!t.planCurrent} className={cn("px-1 pt-4 pb-5 transition-opacity duration-150", !t.planCurrent && "opacity-55")}>
        <p className="num text-[40px] leading-tight font-semibold tracking-[-0.03em]">
          {fmtTokenSized(g.long, t.market.collateral.decimals)} {sym}
        </p>
        <p className="num mt-1.5 text-[15px] font-medium text-ink-2">
          {fmtUsd(g.longUsd, { cents: false })} {loop ? "position" : "long"} from {deposit}
        </p>
      </div>
      <dl className={cn("border-t border-line transition-opacity duration-150", !t.planCurrent && "opacity-55")}>
        <HairRow size="lg" k="Leverage">{fmtLev(p.preview.metrics.leverage)}</HairRow>
        <HairRow size="lg" k="Borrow" sub={`at ${fmtPct(snap.borrowApy)}`}>
          {fmtToken(g.borrow, loan.decimals, borrowed < 10 ? 2 : 0)} {loan.symbol}
        </HairRow>
        {apy !== undefined && (
          <HairRow size="lg" k="Net APY" tone={apy >= 0 ? "up" : "down"}>
            {fmtApy(apy)}
          </HairRow>
        )}
        <HairRow size="lg" k="Liquidation" sub={g.liqSub}>
          {g.liq}
        </HairRow>
        <HairRow size="lg" k="Fees" sub={g.skateFee > 0 ? `swap ${fmtUsd(g.swapFee, { cents: true })}, skate9 ${fmtUsd(g.skateFee, { cents: true })}` : undefined}>
          {fmtUsd(g.fees, { cents: true })}
        </HairRow>
        <HairRow size="lg" k="Max slippage">{fmtUsd(g.worst, { cents: g.worst < 100 })}</HairRow>
        {c && <HairRow size="lg" k="Fills">{t.route === "chunks" ? `${c.chunks} chunks, about ${c.minutes} min` : "Now"}</HairRow>}
      </dl>
      <div className="pt-2">
        <ActionButton chainId={t.chainId} label={label} disabledReason={t.disabledReason} running={t.runner.running} onClick={onSubmit} clearOnMount />
      </div>
    </div>
  );
}
