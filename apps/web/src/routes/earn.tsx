import { marketKey, type SkateMarket } from "@skate/sdk";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { EarnHero } from "../components/earn/EarnHero";
import { EarnPanel } from "../components/earn/EarnPanel";
import { EarnWidget } from "../components/earn/EarnWidget";
import { StrategyChips, StrategyRail } from "../components/earn/StrategyRail";
import { StrategyTable } from "../components/earn/StrategyTable";
import { useStrategies } from "../components/earn/useStrategies";
import { MainnetEarn } from "../components/mainnet/MainnetViews";
import { NoMarkets } from "../components/NoMarkets";
import { useMedia } from "../components/trade/lib";
import type { WidgetView } from "../components/trade/TradeWidget";
import { EarnLine } from "../components/trade/Hero";
import { useTrade } from "../components/trade/useTrade";
import { fmtApy } from "../components/earn/fmt";
import { Notice } from "../components/ui";
import { earnRefLeverage, netApy } from "../lib/earn";
import { isFiniteNumber, useLastSeen } from "../lib/lastSeen";
import { useMarketRates } from "../lib/marketRates";
import { useViewNetwork } from "../lib/network";
import { isOpenForNew, isYieldMarket, pickMarket, sortMarkets, useNetwork, useSnapshots } from "../lib/skate";
import { bestStrategy, compareAt, type Strategy } from "../lib/strategies";
import { useTitle } from "../lib/useTitle";
import { useNativeYields } from "../lib/yields";

/** Earn: loop a yield-bearing dollar. Without `m`, the table of strategies; with it, that strategy's card (`m` a market key). */
export const Route = createFileRoute("/earn")({
  validateSearch: (s: Record<string, unknown>): { m?: string } => (typeof s.m === "string" && s.m ? { m: s.m } : {}),
  component: Earn,
});

function Earn() {
  useTitle("Earn");
  const { m: wanted } = Route.useSearch();
  const navigate = useNavigate({ from: "/earn" });
  const { deployment, chainId, status } = useNetwork();
  const net = useViewNetwork();
  const snaps = useSnapshots();
  const strategies = useStrategies();
  // A retired or delisted market takes no new loops; open ones are managed from Portfolio.
  const markets = useMemo(
    () =>
      deployment
        ? sortMarkets(deployment.markets.filter((x) => isYieldMarket(x.symbol) && isOpenForNew(x.symbol, snaps.data?.[marketKey(x)])))
        : [],
    [deployment, snaps.data],
  );
  const market = pickMarket(markets, wanted);
  // `m` that names no strategy here (a stock, a typo, an old link): the table, at its own address.
  const w = wanted?.toLowerCase();
  const known = !!market && !!w && (marketKey(market).toLowerCase() === w || market.symbol.toLowerCase() === w);
  const stray = !!wanted && !known && !!snaps.data && net !== "mainnet";
  useEffect(() => {
    if (stray) void navigate({ search: {}, replace: true });
  }, [stray, navigate]);
  const select = useCallback((key: string) => void navigate({ search: { m: key } }), [navigate]);

  if (net === "mainnet") return <MainnetEarn />;
  if (!market) return <NoMarkets status={status} chainId={chainId} product={deployment ? "Earn" : "skate9"} />;
  if (!wanted || stray) return <EarnIndex strategies={strategies.rows} loading={strategies.loading} failed={snaps.isError && !snaps.data} />;
  return <EarnMarket market={market} markets={markets} strategies={strategies.rows} onSelect={select} />;
}

/** "Earn up to 9.6% on USDG" over the table: the best open strategy at its reference leverage. */
function EarnIndex({ strategies, loading, failed }: { strategies: Strategy[]; loading: boolean; failed: boolean }) {
  const { chainId } = useNetwork();
  const best = bestStrategy(strategies);
  // The headline renders with the page from the last best seen, then rolls to the live one.
  const seen = useLastSeen(`earn-best:${chainId}`, best?.apy ?? undefined, true, isFiniteNumber);
  const apy = best?.apy ?? seen ?? null;
  return (
    <div className="flex flex-col items-center gap-6 pt-1 sm:gap-9">
      <section aria-labelledby="earn-h" className="flex w-full flex-col items-center text-center sm:pt-4">
        <h1 id="earn-h" className="sr-only">
          {apy !== null && apy > 0 ? `Earn up to ${fmtApy(apy)} on USDG` : "Earn"}
        </h1>
        {apy !== null && apy > 0 ? (
          <AnimatePresence initial={false}>
            <EarnLine apy={apy} upTo />
          </AnimatePresence>
        ) : (
          <div aria-hidden className="h-[106px] sm:h-[72px]" />
        )}
      </section>
      {failed && <Notice tone="danger" icon={CircleAlert} lead="Couldn't reach the network. Retrying." className="w-full max-w-[1000px]" />}
      <StrategyTable rows={strategies} loading={loading} />
    </div>
  );
}

const panelMotion = {
  desktop: { initial: { opacity: 0, x: -36 }, animate: { opacity: 1, x: 0 }, exit: { opacity: 0, x: -36 } },
  mobile: { initial: { opacity: 0, y: -12 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: -12 } },
};
const spring = { type: "spring", stiffness: 380, damping: 38 } as const;

function EarnMarket({
  market,
  markets,
  strategies,
  onSelect,
}: {
  market: SkateMarket;
  markets: SkateMarket[];
  strategies: Strategy[];
  onSelect: (s: string) => void;
}) {
  const t = useTrade(market);
  const snaps = useSnapshots();
  const { chainId } = useNetwork();
  const yields = useNativeYields();
  const native = yields(market.symbol);
  const desktop = useMedia("(min-width: 1024px)");
  const [view, setView] = useState<WidgetView>("form");

  // The headline quotes the reference 5× until there's an amount, then follows the user's leverage.
  const hasAmount = t.amountRaw > 0n;
  const heroLev = hasAmount ? t.settled.lev : earnRefLeverage(t.limits.recommendedMax);
  // The reference headline renders with the page from the last APY seen, then rolls to the live one.
  // Before the snapshot, the worker's cached rates give the reference headline its live number sooner.
  const edgeRates = useMarketRates();
  const rates = t.snap ?? (hasAmount ? undefined : edgeRates?.[marketKey(market)]);
  const liveApy = rates && !native.loading ? netApy(native.apy, rates.borrowApy, heroLev) : undefined;
  // Only a number comes back: anything on this origin can write localStorage (2026-10-29 final F-08).
  const seenApy = useLastSeen(`earn-apy:${chainId}:${marketKey(market)}`, hasAmount ? undefined : liveApy, true, isFiniteNumber);
  const heroApy = liveApy ?? (hasAmount ? undefined : seenApy) ?? null;

  const plan = t.plan;
  // The loop's panel slides out beside the card as soon as there is a plan (an amount), and leaves with it.
  const showPanel = view === "form" && !!plan && !!t.snap;
  const motion = desktop ? panelMotion.desktop : panelMotion.mobile;
  const key = marketKey(market);
  const others = useMemo(() => compareAt(strategies, t.lev), [strategies, t.lev]);

  return (
    <div className="flex flex-col items-center gap-5 pt-1 sm:gap-6">
      <EarnHero symbol={market.symbol} apy={heroApy} lev={heroLev} reserve={heroApy === null && snaps.isPending} />
      {!desktop && <StrategyChips rows={strategies} current={key} />}
      <div className="relative flex w-full flex-col items-center gap-4 lg:flex-row lg:items-start lg:justify-center lg:gap-5">
        {/* The rail replaces the card's market picker on desktop. */}
        {desktop && (
          <m.div layout="position" layoutDependency={showPanel} transition={spring} className="w-[240px] shrink-0 xl:w-[280px]">
            <StrategyRail rows={strategies} current={key} />
          </m.div>
        )}
        <div className="flex w-full min-w-0 flex-col items-center gap-4 lg:w-auto lg:flex-row lg:flex-wrap lg:items-start lg:justify-center lg:gap-5">
          <m.div layout="position" layoutDependency={showPanel} transition={spring} className="w-full max-w-[440px] lg:w-[440px] lg:shrink-0">
            <EarnWidget
              t={t}
              view={view}
              onView={setView}
              picker={!desktop}
              markets={markets} snaps={snaps.data} yields={yields} onSelectMarket={onSelect} />
          </m.div>
          <AnimatePresence mode="popLayout">
            {showPanel && (
              <m.div key="panel" {...motion} transition={spring} className="w-full max-w-[440px] lg:w-[420px] lg:shrink-0">
                {/* A plan that borrows more than the market has can't be opened: dimmed like one still on its way. */}
                <EarnPanel snap={t.snap!} plan={plan} current={t.planCurrent && !t.liquidityShort} lev={t.lev} lltv={t.lltv} yieldApy={native.apy} tradeFeeBps={t.tradeFeeBps}
                  others={others}
                />
              </m.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
