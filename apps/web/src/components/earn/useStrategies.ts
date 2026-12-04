import { leverageLimits, marketKey, toHuman } from "@skate/sdk";
import { useMemo } from "react";
import { useMarketRates } from "../../lib/marketRates";
import { isOpenForNew, isYieldMarket, openViews, sortMarkets, useHoldings, useNetwork, useSnapshots, type MarketViews } from "../../lib/skate";
import { shownStrategies, toStrategy, type Strategy } from "../../lib/strategies";
import { useNativeYields } from "../../lib/yields";

/** Market keys the wallet has a loop in, with any holder. */
const heldKeys = (ms: MarketViews[]) => openViews(ms).map((v) => marketKey(v.market));

/**
 * Every yield market Earn lists, as strategies at their reference leverage, in MARKET_ORDER. `loading` until the
 * snapshots say which markets take new loops: before that, a delisted one would show and then vanish.
 */
export function useStrategies(): { rows: Strategy[]; loading: boolean } {
  const { deployment } = useNetwork();
  const snaps = useSnapshots();
  const yields = useNativeYields();
  // The worker's cached rates stand in until the snapshot loads, as in the headline.
  const edgeRates = useMarketRates();
  const held = useHoldings(heldKeys).data;

  const rows = useMemo(() => {
    if (!deployment || !snaps.data) return [];
    const has = new Set(held ?? []);
    return shownStrategies(
      sortMarkets(deployment.markets.filter((mk) => isYieldMarket(mk.symbol))).map((mk) => {
        const key = marketKey(mk);
        const snap = snaps.data[key];
        const native = yields(mk.symbol);
        return toStrategy({
          key,
          symbol: mk.symbol,
          lltv: Number(mk.params.lltv) / 1e18,
          recommendedMax: leverageLimits(mk.params.lltv).recommendedMax,
          native: native.loading ? null : native.apy,
          borrowApy: (snap ?? edgeRates?.[key])?.borrowApy ?? null,
          priceUsd: snap?.priceUsd ?? null,
          // Loan-token amounts in dollars, at the market's loan decimals (D-07).
          roomUsd: snap ? toHuman(snap.liquidity, mk.loan.decimals) : null,
          open: isOpenForNew(mk.symbol, snap),
          held: has.has(key),
        });
      }),
    );
  }, [deployment, snaps.data, yields, edgeRates, held]);

  return { rows, loading: !snaps.data };
}
