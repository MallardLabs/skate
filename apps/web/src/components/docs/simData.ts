import { deployments, type VenueFunding } from "@skate/sdk";
import { useMemo } from "react";
import { snapBorrowApr } from "../../lib/compare";
import { useFunding } from "../../lib/funding";
import { FUNDING_ASSET, sortMarkets, useNetwork, useSnapshots } from "../../lib/skate";
import { EXAMPLE, examplePrice, simMarkets, type SimMarket } from "./simMath";

/** Markets on the read chain; another bundled deployment's (same LLTVs) when this chain has none. */
export function useSimMarkets(): SimMarket[] {
  const { deployment } = useNetwork();
  return useMemo(() => sortMarkets(simMarkets(deployment ?? Object.values(deployments)[0])), [deployment]);
}

export interface MarketRates {
  price: number;
  borrowApr: number;
  swapBps: number;
  /** skate9's fee on each trade, in bps. */
  tradeFeeBps: number;
  /** Perp venues listing the asset (undefined until the feed answers). */
  rows: VenueFunding[] | undefined;
  /** Price, borrow rate and pool fee come from the chain. */
  live: boolean;
}

/** Live price, borrow rate and funding for one market, with labelled example figures as the fallback. */
export function useMarketRates(symbol: string): MarketRates {
  const snaps = useSnapshots();
  const funding = useFunding();
  const snap = snaps.data?.[symbol];
  const rows = funding.data?.assets[FUNDING_ASSET[symbol] ?? symbol];
  return useMemo(() => {
    const live = !!snap && snap.priceUsd > 0;
    return {
      price: live ? snap.priceUsd : examplePrice(symbol),
      borrowApr: live ? snapBorrowApr(snap) : EXAMPLE.borrowApr,
      swapBps: live ? snap.swapFeeBps : EXAMPLE.swapBps,
      tradeFeeBps: live ? snap.tradeFeeBps : EXAMPLE.tradeFeeBps,
      rows,
      live,
    };
  }, [snap, rows, symbol]);
}
