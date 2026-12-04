import { marketKey, type MarketSnapshot, type SkateMarket } from "@skate/sdk";
import { useEffect, useRef, type ReactNode } from "react";
import type { NativeYield } from "../../lib/yields";
import { MorphCard, type WidgetView } from "../trade/TradeWidget";
import { TradeReview } from "../trade/TradeReview";
import { TxView } from "../trade/TxView";
import { netApy } from "../../lib/earn";
import type { Trade } from "../trade/useTrade";
import { EarnForm } from "./EarnForm";
import { YieldPicker } from "./YieldPicker";

/** The Earn card: the form, the market list and the transaction progress swap in place, as on Trade. */
export function EarnWidget({
  t,
  view,
  onView,
  picker,
  markets,
  snaps,
  yields,
  onSelectMarket,
}: {
  t: Trade;
  view: WidgetView;
  onView: (v: WidgetView) => void;
  /** The card's own market picker: phones only, where the strategy chips scroll out of view. */
  picker: boolean;
  markets: SkateMarket[];
  snaps: Record<string, MarketSnapshot> | undefined;
  yields: (symbol: string) => NativeYield;
  /** Called with the picked market's key. */
  onSelectMarket: (key: string) => void;
}) {
  const pill = useRef<HTMLButtonElement>(null);
  const refocusPill = useRef(false);
  const { runner } = t;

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

  const showTx = view === "tx" && !!runner.steps && !!t.tx;
  const showReview = view === "review" && !!t.plan && !!t.snap;
  const key: WidgetView = (view === "tx" && !showTx) || (view === "review" && !showReview) ? "form" : view;
  const apy = yields(t.market.symbol).apy;

  let content: ReactNode;
  if (view === "picker" && picker)
    content = (
      <YieldPicker
        markets={markets}
        snaps={snaps}
        yields={yields}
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
  else if (showReview)
    content = (
      <TradeReview
        t={t}
        loop
        apy={netApy(apy, t.snap!.borrowApy, t.lev)}
        onBack={() => onView("form")}
        onSubmit={() => t.submit() && onView("tx")}
      />
    );
  else
    content = (
      <EarnForm
        t={t}
        yieldApy={apy}
        pillRef={pill}
        onPick={picker ? () => onView("picker") : undefined}
        onReview={() => onView("review")}
        onShowTx={() => onView("tx")}
      />
    );

  return <MorphCard viewKey={key}>{content}</MorphCard>;
}
