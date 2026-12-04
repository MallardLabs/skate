import { marketKey, type SkateMarket } from "@skate/sdk";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { AnimatePresence, m } from "motion/react";
import { useCallback, useMemo, useState } from "react";
import { useEarnHeadline } from "../components/earn/useEarnHeadline";
import { MainnetTrade } from "../components/mainnet/MainnetViews";
import { NoMarkets } from "../components/NoMarkets";
import { Hero, isHeroEarn, isHeroItems, type HeroItem } from "../components/trade/Hero";
import { costCompare, marketSavings, useMedia } from "../components/trade/lib";
import { PositionPanel } from "../components/trade/PositionPanel";
import { TrimsRow } from "../components/trade/TradeForm";
import { TradeWidget, type WidgetView } from "../components/trade/TradeWidget";
import { useTrade } from "../components/trade/useTrade";
import { useFunding } from "../lib/funding";
import { useLastSeen } from "../lib/lastSeen";
import { useMarketRates } from "../lib/marketRates";
import { useViewNetwork } from "../lib/network";
import { FUNDING_ASSET, isYieldMarket, openMarkets, pickMarket, sortMarkets, useNetwork, useSnapshots } from "../lib/skate";
import { useTitle } from "../lib/useTitle";

/**
 * Trade: the market widget. `m` is the selected market's key ("NVDA", "NVDA-galaxy"); an old link's symbol finds the
 * market keyed by it. Longs only: yield markets open on Earn.
 */
export const Route = createFileRoute("/")({
  validateSearch: (s: Record<string, unknown>): { m?: string } => (typeof s.m === "string" && s.m ? { m: s.m } : {}),
  beforeLoad: ({ search }) => {
    if (search.m && isYieldMarket(search.m)) throw redirect({ to: "/earn", search: { m: search.m }, replace: true });
  },
  component: Trade,
});

function Trade() {
  useTitle("Trade");
  const { m: wanted } = Route.useSearch();
  const navigate = useNavigate({ from: "/" });
  const { deployment, chainId, status } = useNetwork();
  const net = useViewNetwork();
  const markets = useMemo(() => (deployment ? sortMarkets(openMarkets(deployment).filter((x) => !isYieldMarket(x.symbol))) : []), [deployment]);
  const market = pickMarket(markets, wanted);
  const select = useCallback((key: string) => void navigate({ search: { m: key } }), [navigate]);

  if (net === "mainnet") return <MainnetTrade />;
  if (!market) return <NoMarkets status={status} chainId={chainId} />;
  return <TradeMarket market={market} markets={markets} onSelect={select} />;
}

const NO_ITEMS: HeroItem[] = [];

const panelMotion = {
  desktop: { initial: { opacity: 0, x: -36 }, animate: { opacity: 1, x: 0 }, exit: { opacity: 0, x: -36 } },
  mobile: { initial: { opacity: 0, y: -12 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: -12 } },
};

function TradeMarket({ market, markets, onSelect }: { market: SkateMarket; markets: SkateMarket[]; onSelect: (s: string) => void }) {
  const t = useTrade(market);
  const snaps = useSnapshots();
  const funding = useFunding();
  const { chainId, deployment } = useNetwork();
  const hasEarn = useMemo(() => !!deployment?.markets.some((x) => isYieldMarket(x.symbol)), [deployment]);
  const edgeRates = useMarketRates();
  const earnLive = useEarnHeadline();
  const desktop = useMedia("(min-width: 1024px)");
  const [view, setView] = useState<WidgetView>("form");
  const [costOpen, setCostOpen] = useState(false);

  const rows = funding.data?.assets[FUNDING_ASSET[market.symbol] ?? ""];
  const lev = t.settled.lev;
  const cmp = useMemo(() => costCompare(t.snap, rows, lev), [t.snap, rows, lev]);

  // Markets where skate9 beats the cheapest perp at 3×, for the headline reels. Until the snapshots land, the worker's
  // cached rates (the same numbers) stand in, so a first visit's headline doesn't wait on the chain. The reels name an
  // asset: where several curators' markets share one, the one that saves most.
  const rates = snaps.data ?? edgeRates;
  const heroItems = useMemo(() => {
    const out: HeroItem[] = [];
    for (const mk of markets) {
      const r = rates?.[marketKey(mk)];
      const s = r && marketSavings(mk, r, funding.data?.assets[FUNDING_ASSET[mk.symbol] ?? ""]);
      if (!s || s.save <= 0) continue;
      const at = out.findIndex((i) => i.symbol === mk.symbol);
      if (at < 0) out.push({ symbol: mk.symbol, ...s });
      else if (s.save > out[at]!.save) out[at] = { symbol: mk.symbol, ...s };
    }
    return out;
  }, [markets, rates, funding.data]);
  // The headline renders with the page from the last values seen, then rolls to live ones once they load. Each is
  // shape-checked on the way back: anything on this origin can write localStorage (2026-10-29 final F-08).
  const heroLive = rates && (funding.data || funding.isError) ? heroItems : undefined;
  const hero = useLastSeen(`hero:${chainId}`, heroLive, !!funding.data, isHeroItems) ?? NO_ITEMS;
  const earn = useLastSeen(`earn:${chainId}`, rates ? earnLive : undefined, true, isHeroEarn) ?? null;
  const hasAmount = t.amountRaw > 0n;
  const save = cmp?.save;
  const locked = useMemo(
    () => (!hasAmount ? undefined : save !== undefined && save > 0 ? { symbol: market.symbol, lev, save } : null),
    [hasAmount, save, market.symbol, lev],
  );

  const plan = t.plan;
  // The payoff panel slides out beside the card as soon as there is a plan (an amount), and leaves with it.
  const showPanel = view === "form" && !!plan && !!t.snap;
  const motion = desktop ? panelMotion.desktop : panelMotion.mobile;
  const ghost = t.existingMetrics && Number.isFinite(t.existingMetrics.leverage) ? t.existingMetrics.leverage : undefined;

  return (
    <div className="flex flex-col items-center gap-5 pt-1 sm:gap-6">
      <Hero
        items={hero}
        locked={locked}
        symbol={market.symbol}
        reserve={hero.length === 0 && (funding.isPending || snaps.isPending)}
        earn={earn}
        earnRow={hasEarn}
      />
      <div className="relative flex w-full flex-col items-center gap-4 lg:flex-row lg:items-start lg:justify-center">
        <m.div
          layout="position"
          layoutDependency={showPanel}
          transition={{ type: "spring", stiffness: 380, damping: 38 }}
          className="w-full max-w-[440px] lg:w-[440px] lg:shrink-0"
        >
          <TradeWidget
            t={t}
            view={view}
            onView={setView}
            markets={markets}
            snaps={snaps.data}
            funding={funding.data?.assets}
            onSelectMarket={onSelect}
          />
        </m.div>
        <AnimatePresence mode="popLayout">
          {showPanel && (
            <m.div
              key="panel"
              {...motion}
              transition={{ type: "spring", stiffness: 380, damping: 38 }}
              className="w-full max-w-[440px] lg:w-[420px] lg:shrink-0"
            >
              <PositionPanel
                snap={t.snap!}
                plan={plan}
                // A plan that borrows more than the market has can't be opened: dimmed like one still on its way.
                current={t.planCurrent && !t.liquidityShort}
                lev={t.lev}
                liqPrice={t.planCurrent ? plan.preview.metrics.liquidationPrice : t.liqPriceEstimate}
                equityUsd={t.equityUsd}
                lltv={t.lltv}
                ghostLev={ghost}
                tradeFeeBps={t.tradeFeeBps}
                cmp={cmp}
                trims={
                  (t.snap!.trims || t.snap!.trimsUnknown) && !t.trimsOff && plan.preview.metrics.liquidationPrice !== null ? (
                    <TrimsRow snap={t.snap!} liq={plan.preview.metrics.liquidationPrice} lltv={t.lltv} />
                  ) : undefined
                }
                costOpen={costOpen}
                onCostOpen={setCostOpen}
              />
            </m.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
