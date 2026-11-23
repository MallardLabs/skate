import { marketKey, type MarketSnapshot, type SkateMarket } from "@skate/sdk";
import { useEffect, useRef, type ReactNode } from "react";
import type { NativeYield } from "../../lib/yields";
import { MorphCard, type WidgetView } from "../trade/TradeWidget";
import { TxView } from "../trade/TxView";
import type { Trade } from "../trade/useTrade";
import { EarnForm } from "./EarnForm";
import { YieldPicker } from "./YieldPicker";

/** The Earn card: the form, the market list and the transaction progress swap in place, as on Trade. */
export function EarnWidget({
  t,
  view,
  onView,
  markets,
  snaps,
  yields,
  onSelectMarket,
}: {
  t: Trade;
  view: WidgetView;
  onView: (v: WidgetView) => void;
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
  const key: WidgetView = view === "tx" && !showTx ? "form" : view;

  let content: ReactNode;
  if (view === "picker")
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
  else
    content = (
      <EarnForm
        t={t}
        yieldApy={yields(t.market.symbol).apy}
        pillRef={pill}
        onPick={() => onView("picker")}
        onSubmit={() => t.submit() && onView("tx")}
        onShowTx={() => onView("tx")}
      />
    );

  return <MorphCard viewKey={key}>{content}</MorphCard>;
}
