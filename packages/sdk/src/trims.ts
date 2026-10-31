import { BPS, collateralValue, mulDivDown, mulDivUp, toHuman, WAD, wMulDown } from "./math";
import type { SkateMarket } from "./deployments";
import { oraclePriceToUsd, type PositionAmounts } from "./position";
import type { MarketSnapshot, TrimParams } from "./reads";

/**
 * Gentle trims (Morpho PreLiquidation through skate9 accounts). A few LTV points before Morpho's liquidation line,
 * skate9's keeper repays a slice of the debt and takes that much collateral plus a small fee (1–2%), instead of a
 * liquidator taking a big piece at Morpho's full bonus. Trims only help when the price slides: a price that gaps past
 * the liquidation line (a stock at the open) skips them.
 */

/** Collateral price (USD per whole token) at which trims start, or null without debt. */
export function trimPriceUsd(market: SkateMarket, p: PositionAmounts, trims: Pick<TrimParams, "preLltv">): number | null {
  if (p.debt === 0n || p.collateral === 0n) return null;
  const debtUsd = toHuman(p.debt, market.loan.decimals);
  const coll = toHuman(p.collateral, market.collateral.decimals);
  return debtUsd / (coll * (Number(trims.preLltv) / 1e18));
}

/** How far the price can fall before trims start, as a fraction (0.1 = 10%). null without debt. */
export function distanceToTrims(snap: MarketSnapshot, p: PositionAmounts): number | null {
  if (!snap.trims) return null;
  const at = trimPriceUsd(snap.market, p, snap.trims);
  const price = oraclePriceToUsd(snap.market, snap.oraclePrice);
  return at === null || price <= 0 ? null : 1 - at / price;
}

export interface TrimPlan {
  /** Borrow shares the trim repays: the most PreLiquidation allows at this LTV, less a hair for interest. */
  repaidShares: bigint;
  /** USDG the trimmer pays, roughly. */
  repaidAssets: bigint;
  /** Collateral the trimmer takes, roughly (fee included). */
  seized: bigint;
  /** The trimmer's fee, in USDG at the oracle price. */
  fee: bigint;
}

/**
 * The trim a position allows right now (null when it's outside the trim band: under the start, or already past
 * Morpho's liquidation line). Mirrors PreLiquidation.preLiquidate's band checks, close and incentive factors, rounding
 * included.
 */
export function planTrim(snap: MarketSnapshot, p: PositionAmounts & { borrowShares: bigint }): TrimPlan | null {
  const t = snap.trims;
  if (!t || p.borrowShares === 0n) return null;
  const value = collateralValue(p.collateral, snap.oraclePrice);
  if (value === 0n) return null;
  const lltv = snap.market.params.lltv;
  // The band and the LTV as PreLiquidation computes them (`debt` is its toAssetsUp): a floored LTV can sit a wei under
  // a line the position is over, once a wei of debt is worth less than a wei of LTV.
  if (p.debt > wMulDown(value, lltv) || p.debt <= wMulDown(value, t.preLltv)) return null;
  const ltv = mulDivUp(p.debt, WAD, value);
  const quotient = ((ltv - t.preLltv) * WAD) / (lltv - t.preLltv);
  const lcf = (quotient * (t.preLCF2 - t.preLCF1)) / WAD + t.preLCF1;
  const lif = (quotient * (t.preLIF2 - t.preLIF1)) / WAD + t.preLIF1;
  // 0.5% under the cap, so interest accrued before the trim lands can't push it over.
  const repaidShares = (((p.borrowShares * lcf) / WAD) * 9_950n) / BPS;
  if (repaidShares === 0n) return null;
  const repaidAssets = mulDivDown(repaidShares, snap.state.totalBorrowAssets + 1n, snap.state.totalBorrowShares + 10n ** 6n);
  const seizedValue = (repaidAssets * lif) / WAD;
  const seized = mulDivDown(seizedValue, 10n ** 36n, snap.oraclePrice);
  // Dust: a trim that seizes nothing is one Morpho refuses.
  if (seized === 0n) return null;
  return { repaidShares, repaidAssets, seized, fee: seizedValue - repaidAssets };
}

