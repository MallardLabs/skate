import { toHuman } from "@skate/sdk";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, Check } from "lucide-react";
import { m } from "motion/react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { fmtLev, fmtPrice, fmtTokenSized, fmtUsd } from "../../lib/format";
import type { TxStep } from "../../lib/tx";
import type { ShareData } from "../ShareSheet";
import { ProgressRing, TxSteps } from "../TxProgress";
import { Button, buttonClass } from "../ui";
import { fmtLevShort } from "./lib";
import type { TxInfo } from "./useTrade";

/* The share sheet (and its canvas card) loads the first time someone shares, not with the trade page. */
const ShareSheet = lazy(() => import("../ShareSheet").then((mod) => ({ default: mod.ShareSheet })));

/** Approve → sign → open, then "Position opened" or the error with a retry. */
export function TxView({
  info,
  steps,
  chainId,
  onBack,
  onRetry,
  onDone,
}: {
  info: TxInfo;
  steps: TxStep[];
  chainId: number;
  onBack: () => void;
  onRetry: () => void;
  onDone: () => void;
}) {
  // A reverted receipt can surface as an error with no message; never leave the failed step blank.
  const shown = steps.map((s) =>
    s.status === "error" && !s.error?.trim() ? { ...s, error: "Transaction reverted. Nothing was traded." } : s,
  );
  const failed = steps.some((s) => s.status === "error");
  const done = !failed && steps.length > 0 && steps.every((s) => s.status === "done");
  const active = steps.find((s) => s.status === "wallet" || s.status === "pending");
  const progress = (steps.filter((s) => s.status === "done").length + (active ? 0.5 : 0)) / Math.max(steps.length, 1);
  const heading = useRef<HTMLHeadingElement>(null);
  // null until the first share: the sheet stays mounted after that so it can animate out.
  const [sharing, setSharing] = useState<boolean | null>(null);
  // Stable, so the dialog doesn't re-run its focus handling every time the trade page re-renders.
  const closeShare = useCallback(() => setSharing(false), []);
  const [openedAt] = useState(() => Date.now());

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [done, failed]);

  const lev = fmtLevShort(info.lev);
  const amount = `${fmtTokenSized(info.collateral, info.decimals)} ${info.symbol}`;

  if (done && info.chunks) {
    // A chunk order: the first chunk is in and the rest fill in the background. The card sinks toward the island
    // while the widget goes back to the form (TradeWidget), and the island takes over.
    return (
      <m.div
        role="status"
        initial={{ opacity: 1, y: 0, scale: 1 }}
        animate={{ opacity: [1, 1, 0], y: [0, 0, 120], scale: [1, 1, 0.55], filter: ["blur(0px)", "blur(0px)", "blur(6px)"] }}
        transition={{ duration: 0.9, times: [0, 0.35, 1], ease: [0.5, 0, 0.75, 0] }}
        className="flex flex-col items-center px-1 pt-6 pb-6 text-center"
      >
        <m.span
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ type: "spring", stiffness: 380, damping: 22 }}
          className="flex size-[64px] items-center justify-center rounded-full border-2 border-up/70 bg-up/[0.06] text-up"
        >
          <Check width={28} height={28} strokeWidth={2.4} aria-hidden />
        </m.span>
        <h2 ref={heading} tabIndex={-1} className="mt-4 text-[20px] font-semibold tracking-[-0.02em] text-balance outline-none">
          Chunk 1 of {info.chunks} in
        </h2>
        <p className="mt-2 text-sm font-medium text-ink-2">The rest fill in the background.</p>
      </m.div>
    );
  }

  if (done) {
    // A long's card shows the position (its leverage) until there's P&L to show. Loops aren't shared, as on Portfolio.
    const qty = toHuman(info.collateral, info.decimals);
    const share: ShareData = {
      symbol: info.symbol,
      leverage: info.lev,
      pnlPct: null,
      pnlUsd: null,
      price: qty > 0 ? info.valueUsd / qty : 0,
      openedAt: info.increase ? undefined : openedAt,
    };
    return (
      <div role="status" className="flex flex-col items-center px-1 pt-6 pb-1 text-center">
        <m.span
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ type: "spring", stiffness: 380, damping: 22 }}
          className="flex size-[84px] items-center justify-center rounded-full border-2 border-up/70 bg-up/[0.06] text-up shadow-[0_0_28px_rgb(91_228_155/0.25)] light:shadow-none"
        >
          <Check width={34} height={34} strokeWidth={2.4} aria-hidden />
        </m.span>
        {/* Balanced, with "at 5×" kept together, so a phone never leaves the leverage alone on a line. */}
        <h2 ref={heading} tabIndex={-1} className="mt-5 text-[24px] font-semibold tracking-[-0.02em] text-balance outline-none">
          {info.increase ? `${info.symbol}${info.loop ? " loop" : ""} now at\u00a0${lev}` : `${lev} ${info.symbol} ${info.loop ? "loop" : "long"} open`}
        </h2>
        <p className="num mt-2.5 text-sm font-medium text-ink-2">
          {amount}
          {info.liqPrice !== null && (
            <span className="ml-3 inline-block whitespace-nowrap">
              {info.loop ? `Liquidation if rate hits ${fmtPrice(info.liqPrice, 4)}` : `Liquidation ${fmtUsd(info.liqPrice, { cents: false })}`}
            </span>
          )}
        </p>
        <div className="mt-7 grid w-full grid-cols-2 gap-2">
          <Link to="/portfolio" search={{ m: info.key }} className={buttonClass("primary", "lg", "px-3")}>
            View position
          </Link>
          {info.loop ? (
            <Button variant="secondary" size="lg" className="px-3" onClick={onDone}>
              Loop more
            </Button>
          ) : (
            <Button variant="secondary" size="lg" className="px-3" onClick={() => setSharing(true)}>
              Share
            </Button>
          )}
        </div>
        {!info.loop && (
          <button type="button" onClick={onDone} className="mt-4 rounded-md text-[13px] font-semibold text-ink-2 transition-colors hover:text-ink">
            Open another
          </button>
        )}
        {sharing !== null &&
          createPortal(
            <Suspense fallback={null}>
              <ShareSheet open={sharing} onClose={closeShare} data={share} />
            </Suspense>,
            document.body,
          )}
      </div>
    );
  }

  const title = failed
    ? info.increase
      ? "Couldn't increase"
      : "Couldn't open"
    : info.increase
      ? `Increasing to ${fmtLev(info.lev)}`
      : `Opening ${lev} ${info.symbol}${info.loop ? " loop" : ""}`;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2.5 pb-1.5">
        <button
          type="button"
          aria-label="Back"
          onClick={onBack}
          className="hit pointer-coarse:relative flex size-9 shrink-0 items-center justify-center rounded-full bg-raised transition-colors hover:bg-chip"
        >
          <ArrowLeft width={18} height={18} aria-hidden />
        </button>
        <h2 ref={heading} tabIndex={-1} className="text-[17px] font-semibold outline-none">
          {title}
        </h2>
      </div>
      <div className="flex flex-col items-center gap-2.5 pt-[18px] pb-[22px] text-center">
        <ProgressRing progress={failed ? 1 : progress} symbol={info.symbol} tone={failed ? "error" : undefined} />
        <p className="num mt-2 text-[30px] font-semibold tracking-[-0.03em]">{amount}</p>
        <p className="num text-sm font-medium text-ink-2">
          {fmtUsd(info.valueUsd, { cents: false })} at {fmtLev(info.lev)}
        </p>
      </div>
      <TxSteps steps={shown} chainId={chainId} />
      <div className="pt-2">
        {failed ? (
          <Button size="lg" className="w-full" onClick={onRetry}>
            Try again
          </Button>
        ) : (
          <Button size="lg" className="w-full" disabled>
            {active?.status === "pending" ? "Waiting for the network" : "Confirm in wallet"}
          </Button>
        )}
      </div>
    </div>
  );
}
