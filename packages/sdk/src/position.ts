import { collateralValue, mulDivDown, toHuman, WAD } from "./math";
import type { MarketParams } from "./deployments";

/** What position math needs of a market: its LLTV and token decimals (a SkateMarket, or a mainnet view market). */
export interface PricedMarket {
  params: Pick<MarketParams, "lltv">;
  loan: { decimals: number };
  collateral: { decimals: number };
}

export interface PositionAmounts {
  /** Collateral units. */
  collateral: bigint;
  /** USDG owed, with interest accrued (rounded up, as Morpho will charge on repay). */
  debt: bigint;
}

export interface PositionMetrics {
  /** USDG value of the collateral at the oracle price. */
  collateralValue: bigint;
  /** collateralValue - debt, in USDG. */
  equity: bigint;
  /** Exposure / equity. Infinity when equity <= 0. */
  leverage: number;
  /** debt / collateralValue. */
  ltv: number;
  /** collateralValue * LLTV / debt. Liquidatable below 1. Infinity without debt. */
  healthFactor: number;
  /** Collateral price (USD per whole token) at which the position becomes liquidatable. null without debt. */
  liquidationPrice: number | null;
  /** Percentage drop from the current price to the liquidation price. null without debt. */
  distanceToLiquidation: number | null;
}

/**
 * @param oraclePrice Morpho oracle price: USDG raw units per collateral raw unit, scaled 1e36.
 */
export function positionMetrics(market: PricedMarket, p: PositionAmounts, oraclePrice: bigint): PositionMetrics {
  const value = collateralValue(p.collateral, oraclePrice);
  const equity = value - p.debt;
  const lltv = Number(market.params.lltv) / 1e18;
  const ltv = value === 0n ? 0 : Number(mulDivDown(p.debt, WAD, value)) / 1e18;
  const leverage = equity > 0n ? Number(value) / Number(equity) : Number.POSITIVE_INFINITY;
  const healthFactor = p.debt === 0n ? Number.POSITIVE_INFINITY : (Number(value) * lltv) / Number(p.debt);

  let liquidationPrice: number | null = null;
  let distanceToLiquidation: number | null = null;
  if (p.debt > 0n && p.collateral > 0n) {
    const debtUsd = toHuman(p.debt, market.loan.decimals);
    const coll = toHuman(p.collateral, market.collateral.decimals);
    liquidationPrice = debtUsd / (coll * lltv);
    const price = oraclePriceToUsd(market, oraclePrice);
    distanceToLiquidation = price > 0 ? 1 - liquidationPrice / price : null;
  }

  return { collateralValue: value, equity, leverage, ltv, healthFactor, liquidationPrice, distanceToLiquidation };
}

/** Morpho oracle price -> USD per whole collateral token (assuming USDG = $1). */
export function oraclePriceToUsd(market: PricedMarket, oraclePrice: bigint): number {
  // price = usd * 1e36 * 10^loanDec / 10^collDec
  const scale = 36 + market.loan.decimals - market.collateral.decimals;
  return Number(oraclePrice) / 10 ** scale;
}

/** Inverse of oraclePriceToUsd, for previews and tests. */
export function usdToOraclePrice(market: PricedMarket, usd: number): bigint {
  const scale = 36 + market.loan.decimals - market.collateral.decimals;
  // Split to keep precision: usd in 1e8 fixed point.
  return (BigInt(Math.round(usd * 1e8)) * 10n ** BigInt(scale)) / 10n ** 8n;
}
