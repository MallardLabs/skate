import { marketKey, type MarketSnapshot, type SkateMarket, type VenueFunding } from "@skate/sdk";
import { AnimatePresence, m } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { introAnimate } from "../intro/engine";
import { IntroStage, useIntroEffect, useIntroMount } from "../intro/hooks";
import { E, T } from "../intro/timeline";
import { MarketPicker } from "./MarketPicker";
import { EASE } from "./lib";
import { TradeForm } from "./TradeForm";
import { TradeReview } from "./TradeReview";
import { TxView } from "./TxView";
import type { Trade } from "./useTrade";

export type WidgetView = "form" | "picker" | "review" | "tx";

/** The trade card. Its content swaps in place between the form, the market list and the transaction progress. */
export function TradeWidget({
  t,
  view,
  onView,
  details,
  onDetails,
  markets,
  snaps,
  funding,
  onSelectMarket,
}: {
  t: Trade;
  view: WidgetView;
  details: boolean;
  onDetails: () => void;
  onView: (v: WidgetView) => void;
  markets: SkateMarket[];
  snaps: Record<string, MarketSnapshot> | undefined;
  funding: Record<string, VenueFunding[]> | undefined;
  /** Called with the picked market's key. */
  onSelectMarket: (key: string) => void;
}) {
  const pill = useRef<HTMLButtonElement>(null);
  const refocusPill = useRef(false);
  const { runner } = t;
  // First load of a session: the card rises and the form's rows follow (TradeForm reads IntroStage).
  const intro = useIntroMount("stage");

  useEffect(() => {
    if (view === "form" && refocusPill.current) {
      refocusPill.current = false;
      pill.current?.focus({ preventScroll: true });
    }
  }, [view]);

  const toForm = () => {
    refocusPill.current = true;
    onView("form");
  };
  const submit = () => {
    if (t.submit()) onView("tx");
  };

  const showTx = view === "tx" && !!runner.steps && !!t.tx;

  // A chunk order is placed: hand it to the island and free the widget for the next trade.
  const placed = showTx && !!t.tx?.chunks && runner.steps!.every((s) => s.status === "done");
  const handOff = useRef(() => {});
  handOff.current = () => {
    runner.reset();
    onView("form");
  };
  useEffect(() => {
    if (!placed) return;
    const id = setTimeout(() => handOff.current(), 850);
    return () => clearTimeout(id);
  }, [placed]);
  // The review needs a plan to show; without one (the amount cleared, the plan failed) it falls back to the form.
  const showReview = view === "review" && !!t.plan && !!t.snap;
  const key: WidgetView = (view === "tx" && !showTx) || (view === "review" && !showReview) ? "form" : view;

  let content: ReactNode;
  if (view === "picker")
    content = (
      <MarketPicker
        markets={markets}
        snaps={snaps}
        funding={funding}
        current={marketKey(t.market)}
        onBack={toForm}
        onSelect={(s) => {
          if (s !== marketKey(t.market) && !runner.running) runner.reset();
          onSelectMarket(s);
          toForm();
        }}
      />
    );
  else if (showTx)
    content = (
      <TxView
        info={t.tx!}
        steps={runner.steps!}
        chainId={t.chainId}
        onBack={() => {
          if (!runner.running) runner.reset();
          onView("form");
        }}
        onRetry={() => {
          if (!t.submit()) {
            runner.reset();
            onView("form");
          }
        }}
        onDone={() => {
          runner.reset();
          onView("form");
        }}
      />
    );
  else if (showReview) content = <TradeReview t={t} onBack={() => onView("form")} onSubmit={submit} />;
  else
    content = (
      <TradeForm
        t={t}
        pillRef={pill}
        details={details}
        onDetails={onDetails}
        onPick={() => onView("picker")}
        onReview={() => onView("review")}
        onShowTx={() => onView("tx")}
      />
    );

  return (
    <IntroStage.Provider value={intro}>
      <MorphCard viewKey={key} intro={intro}>
        {content}
      </MorphCard>
    </IntroStage.Provider>
  );
}

/**
 * A card whose height follows its content, so swapping views (or a notice appearing) glides instead of jumping. The
 * outgoing view fades out on top while the card resizes to the incoming one.
 */
export function MorphCard({ viewKey, children, className, intro }: { viewKey: string; children: ReactNode; className?: string; intro?: boolean }) {
  const card = useRef<HTMLDivElement>(null);
  useIntroEffect(!!intro, () => [
    introAnimate(card.current, [{ opacity: 0, transform: "translateY(24px) scale(0.98)" }, { opacity: 1, transform: "none" }], {
      at: T.card.start,
      dur: T.card.dur,
      ease: E.expo,
    }),
  ]);
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <m.div
      ref={card}
      className={cn("w-full overflow-hidden rounded-[26px] border border-line bg-panel shadow-card sm:rounded-card", className)}
      initial={false}
      animate={height === null ? undefined : { height: height + 2 }}
      transition={{ duration: 0.32, ease: EASE }}
    >
      <div ref={inner} className="relative p-4 sm:p-5">
        <AnimatePresence mode="popLayout" initial={false}>
          <m.div
            key={viewKey}
            initial={{ opacity: 0, scale: 0.985 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.985 }}
            transition={{ duration: 0.22, ease: EASE }}
          >
            {children}
          </m.div>
        </AnimatePresence>
      </div>
    </m.div>
  );
}
