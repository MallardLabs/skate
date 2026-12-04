import { leverageLimits, marketKey } from "@skate/sdk";
import { useMemo } from "react";
import { useFunding } from "../../lib/funding";
import { FALLBACK_LLTV_WAD, liquidationDrop, tourLeverage, tourMarket } from "../../lib/onboarding";
import { FUNDING_ASSET, openMarkets, useNetwork, useSnapshots } from "../../lib/skate";
import { costCompare } from "../trade/lib";

/** What the mockups show when there's no chain or funding data. */
const STATIC = { price: 181.92, cost: { loop: 0.128, perpMin: 0.24, perpMax: 0.33, save: 0.47 } };

/** The example position every step describes: a $1,000 deposit at the tour's leverage. */
export const DEPOSIT_USD = 1_000;

export interface TourNumbers {
  symbol: string;
  /** Live oracle price, the mockup's NVDA price, or null for another market with no data yet. */
  price: number | null;
  /** The slider cap (the SDK's recommendedMax). */
  cap: number;
  /** The leverage every step quotes: the market's reference leverage, rounded down to a whole number (2× or 3×). */
  lev: number;
  /** Fall to liquidation for a fresh position at `lev` (0.134 = 13.4%). */
  drop: number;
  /** Yearly carry on equity: skate9's interest against the perp venues' funding. */
  cost: { loop: number; perpMin: number; perpMax: number; save: number };
  /** False while any of the above are the mockups' sample numbers rather than live data. */
  live: boolean;
}

/** Live numbers for the tour's market where the app has them, else the mockups'. */
export function useTourNumbers(): TourNumbers {
  const { deployment } = useNetwork();
  const snaps = useSnapshots();
  const funding = useFunding();
  const market = tourMarket(deployment && openMarkets(deployment));
  const symbol = market?.symbol ?? "NVDA";
  const snap = snaps.data?.[market ? marketKey(market) : symbol];
  const rows = funding.data?.assets[FUNDING_ASSET[symbol] ?? ""];
  const lltvWad = market?.params.lltv ?? FALLBACK_LLTV_WAD;

  return useMemo(() => {
    const cap = leverageLimits(lltvWad).recommendedMax;
    const lev = tourLeverage(cap);
    const cmp = costCompare(snap, rows, lev);
    return {
      symbol,
      price: snap?.priceUsd ?? (symbol === "NVDA" ? STATIC.price : null),
      cap,
      lev,
      drop: liquidationDrop(lev, Number(lltvWad) / 1e18),
      cost: cmp ? { loop: cmp.loopPct, perpMin: cmp.perpMin, perpMax: cmp.perpMax, save: cmp.save } : STATIC.cost,
      live: !!snap && !!cmp,
    };
  }, [lltvWad, symbol, snap, rows]);
}
