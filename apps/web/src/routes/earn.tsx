import { marketKey, type SkateMarket } from "@skate/sdk";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AnimatePresence, m } from "motion/react";
import { useCallback, useMemo, useState } from "react";
import { EarnHero } from "../components/earn/EarnHero";
import { EarnPanel } from "../components/earn/EarnPanel";
import { EarnWidget } from "../components/earn/EarnWidget";
import { MainnetEarn } from "../components/mainnet/MainnetViews";
import { NoMarkets } from "../components/NoMarkets";
import { useMedia } from "../components/trade/lib";
import type { WidgetView } from "../components/trade/TradeWidget";
import { useTrade } from "../components/trade/useTrade";
import { earnRefLeverage, netApy } from "../lib/earn";
import { isFiniteNumber, useLastSeen } from "../lib/lastSeen";
import { useMarketRates } from "../lib/marketRates";
import { useViewNetwork } from "../lib/network";
import { isOpenForNew, isYieldMarket, pickMarket, sortMarkets, useNetwork, useSnapshots } from "../lib/skate";
import { useTitle } from "../lib/useTitle";
import { useNativeYields } from "../lib/yields";

/** Earn: loop a yield-bearing dollar. `m` is the selected yield market's symbol. */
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
  // A retired or delisted market (syrupUSDG, which spUSDG replaced) takes no new loops; open ones are managed from
  // Portfolio.
  const markets = useMemo(
    () =>
      deployment
        ? sortMarkets(deployment.markets.filter((x) => isYieldMarket(x.symbol) && isOpenForNew(x.symbol, snaps.data?.[marketKey(x)])))
        : [],
    [deployment, snaps.data],
  );
  const market = pickMarket(markets, wanted);
  const select = useCallback((key: string) => void navigate({ search: { m: key } }), [navigate]);

  if (net === "mainnet") return <MainnetEarn />;
  if (!market) return <NoMarkets status={status} chainId={chainId} product={deployment ? "Earn" : "skate9"} />;
  return <EarnMarket market={market} markets={markets} onSelect={select} />;
}

const panelMotion = {
  desktop: { initial: { opacity: 0, x: -36 }, animate: { opacity: 1, x: 0 }, exit: { opacity: 0, x: -36 } },
  mobile: { initial: { opacity: 0, y: -12 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: -12 } },
};
const spring = { type: "spring", stiffness: 380, damping: 38 } as const;

function EarnMarket({ market, markets, onSelect }: { market: SkateMarket; markets: SkateMarket[]; onSelect: (s: string) => void }) {
  const t = useTrade(market);
  const snaps = useSnapshots();
  const { chainId } = useNetwork();
  const yields = useNativeYields();
  const native = yields(market.symbol);
  const desktop = useMedia("(min-width: 1024px)");
  const [view, setView] = useState<WidgetView>("form");
  // The loop's panel opens on demand from the card's Details row (App v2).
  const [details, setDetails] = useState(false);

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
  const showPanel = view === "form" && details && !!plan && !!t.snap;
  const motion = desktop ? panelMotion.desktop : panelMotion.mobile;

  return (
    <div className="flex flex-col items-center gap-5 pt-1 sm:gap-6">
      <EarnHero symbol={market.symbol} apy={heroApy} lev={heroLev} reserve={heroApy === null && snaps.isPending} />
      <div className="relative flex w-full flex-col items-center gap-4 lg:flex-row lg:items-start lg:justify-center">
        <m.div layout="position" layoutDependency={showPanel} transition={spring} className="w-full max-w-[440px] lg:w-[440px] lg:shrink-0">
          <EarnWidget
            t={t}
            view={view}
            onView={setView}
            details={details}
            onDetails={() => setDetails((d) => !d)}
            markets={markets} snaps={snaps.data} yields={yields} onSelectMarket={onSelect} />
        </m.div>
        <AnimatePresence mode="popLayout">
          {showPanel && (
            <m.div key="panel" {...motion} transition={spring} className="w-full max-w-[440px] lg:w-[420px] lg:shrink-0">
              <EarnPanel snap={t.snap!} plan={plan} current={t.planCurrent} lev={t.lev} lltv={t.lltv} yieldApy={native.apy} tradeFeeBps={t.tradeFeeBps}
                onClose={() => setDetails(false)}
              />
            </m.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
