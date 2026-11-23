import { leverageLimits, marketKey } from "@skate/sdk";
import { useMemo } from "react";
import { earnRefLeverage, netApy } from "../../lib/earn";
import { isOpenForNew, isYieldMarket, sortMarkets, useNetwork, useSnapshots } from "../../lib/skate";
import { useMarketRates } from "../../lib/marketRates";
import { useNativeYield } from "../../lib/yields";

export interface EarnHeadline {
  symbol: string;
  /** Net APY at `lev`, a yearly decimal. */
  apy: number;
  lev: number;
}

/**
 * "Earn 8.2% on USDG at 5×": a yield market's net APY at Earn's reference leverage, on today's rates. The first yield
 * market still taking new loops unless `symbol` names one; null until its rates and native yield load, or when the chain has no yield market. The object
 * only changes when a number does, so memoised consumers (Trade's hero) don't re-render for nothing.
 */
export function useEarnHeadline(symbol?: string): EarnHeadline | null {
  const { deployment } = useNetwork();
  const snaps = useSnapshots();
  const market = sortMarkets(deployment?.markets ?? []).find(
    (mk) =>
      isYieldMarket(mk.symbol) &&
      (symbol === undefined ? isOpenForNew(mk.symbol, snaps.data?.[marketKey(mk)]) : mk.symbol === symbol),
  );
  const native = useNativeYield(market?.symbol ?? "");
  const edgeRates = useMarketRates();
  // The worker's cached rates stand in until the snapshot loads; never the stand-in yield while its feed is loading.
  const rates = market ? (snaps.data?.[marketKey(market)] ?? edgeRates?.[marketKey(market)]) : undefined;
  const lev = market ? earnRefLeverage(leverageLimits(market.params.lltv).recommendedMax) : 0;
  const apy = rates && !native.loading ? netApy(native.apy, rates.borrowApy, lev) : null;
  const sym = market?.symbol;
  return useMemo(() => (sym && apy !== null ? { symbol: sym, lev, apy } : null), [sym, lev, apy]);
}
