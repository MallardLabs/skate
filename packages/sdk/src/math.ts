/**
 * Morpho Blue math, ported from the audited Solidity (MathLib, SharesMathLib, MorphoBalancesLib) so the UI can show
 * the same numbers the contracts will compute. All amounts are raw token units (bigint).
 */

export const WAD = 10n ** 18n;
export const ORACLE_PRICE_SCALE = 10n ** 36n;
export const SECONDS_PER_YEAR = 365n * 24n * 60n * 60n;
export const BPS = 10_000n;

const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;

export const mulDivDown = (x: bigint, y: bigint, d: bigint) => (x * y) / d;
export const mulDivUp = (x: bigint, y: bigint, d: bigint) => (x * y + (d - 1n)) / d;
export const wMulDown = (x: bigint, y: bigint) => mulDivDown(x, y, WAD);

export const toAssetsUp = (shares: bigint, totalAssets: bigint, totalShares: bigint) =>
  mulDivUp(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);
export const toAssetsDown = (shares: bigint, totalAssets: bigint, totalShares: bigint) =>
  mulDivDown(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);
export const toSharesDown = (assets: bigint, totalAssets: bigint, totalShares: bigint) =>
  mulDivDown(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS);

/** e^(x*n) - 1 to three Taylor terms, as Morpho compounds interest. */
export function wTaylorCompounded(x: bigint, n: bigint): bigint {
  const first = x * n;
  const second = mulDivDown(first, first, 2n * WAD);
  const third = mulDivDown(second, first, 3n * WAD);
  return first + second + third;
}

export interface MarketState {
  totalSupplyAssets: bigint;
  totalSupplyShares: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  lastUpdate: bigint;
  fee: bigint;
}

/** Market totals with interest accrued up to `timestamp` at `borrowRate` (per second, WAD). */
export function accrue(m: MarketState, borrowRate: bigint, timestamp: bigint): MarketState {
  const elapsed = timestamp > m.lastUpdate ? timestamp - m.lastUpdate : 0n;
  if (elapsed === 0n || m.totalBorrowAssets === 0n) return m;
  const interest = wMulDown(m.totalBorrowAssets, wTaylorCompounded(borrowRate, elapsed));
  const feeAmount = wMulDown(interest, m.fee);
  const feeShares = toSharesDown(feeAmount, m.totalSupplyAssets + interest - feeAmount, m.totalSupplyShares);
  return {
    ...m,
    totalBorrowAssets: m.totalBorrowAssets + interest,
    totalSupplyAssets: m.totalSupplyAssets + interest,
    totalSupplyShares: m.totalSupplyShares + feeShares,
    lastUpdate: timestamp,
  };
}

export const utilization = (m: MarketState) =>
  m.totalSupplyAssets === 0n ? 0 : Number(mulDivDown(m.totalBorrowAssets, WAD, m.totalSupplyAssets)) / 1e18;

/** Simple annual rate from Morpho's per-second WAD rate. */
export const rateToApr = (ratePerSecond: bigint) => Number(ratePerSecond * SECONDS_PER_YEAR) / 1e18;
/** Continuously compounded APY, which is what Morpho's Taylor compounding approximates. */
export const rateToApy = (ratePerSecond: bigint) => Math.expm1(rateToApr(ratePerSecond));

export function supplyApy(borrowRatePerSecond: bigint, m: MarketState): number {
  const fee = Number(m.fee) / 1e18;
  return rateToApy(borrowRatePerSecond) * utilization(m) * (1 - fee);
}

/** Loan-token amount worth `collateral` at Morpho oracle `price` (scaled 1e36, decimals-adjusted). */
export const collateralValue = (collateral: bigint, price: bigint) => mulDivDown(collateral, price, ORACLE_PRICE_SCALE);

/** Morpho's max leverage at LLTV: 1 / (1 - LLTV). */
export const maxLeverage = (lltv: bigint) => 1 / (1 - Number(lltv) / 1e18);

/** Convert a leverage multiple (e.g. 2.5) to integer basis points (25000) for exact bigint math. */
export const leverageToBps = (leverage: number) => BigInt(Math.round(leverage * 10_000));

export const toHuman = (amount: bigint, decimals: number) => Number(amount) / 10 ** decimals;
