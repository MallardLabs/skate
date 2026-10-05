import { maxUint256, type Address, type PublicClient } from "viem";
import { swapperAbi } from "./abis";
import type { DeleverageArgs, OpenArgs } from "./bundles";
import type { SkateDeployment } from "./deployments";
import { BPS, collateralValue, leverageToBps, mulDivDown, ORACLE_PRICE_SCALE, toSharesDown } from "./math";
import { positionMetrics, type PositionMetrics } from "./position";
import type { MarketSnapshot, UserPosition } from "./reads";

/** Swap pricing source. On testnet this is the oracle swapper; on mainnet it would wrap a Uniswap quoter. */
export interface Quoter {
  /** Output for an exact input. */
  quote(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<bigint>;
  /** Input needed for an exact output. */
  quoteIn(tokenIn: Address, tokenOut: Address, amountOut: bigint): Promise<bigint>;
}

export function swapperQuoter(client: PublicClient, d: SkateDeployment): Quoter {
  return {
    async quote(tokenIn, tokenOut, amountIn) {
      if (amountIn === 0n) return 0n;
      const [out] = await client.readContract({
        address: d.swapper,
        abi: swapperAbi,
        functionName: "quote",
        args: [tokenIn, tokenOut, amountIn],
      });
      return out;
    },
    async quoteIn(tokenIn, tokenOut, amountOut) {
      if (amountOut === 0n) return 0n;
      return client.readContract({
        address: d.swapper,
        abi: swapperAbi,
        functionName: "quoteIn",
        args: [tokenIn, tokenOut, amountOut],
      });
    },
  };
}

export interface Preview {
  collateral: bigint;
  debt: bigint;
  metrics: PositionMetrics;
  /** USDG lost to swap fees and slippage buffer in this action (approximate, at oracle price). */
  swapCost: bigint;
}

const bump = (x: bigint, bps: bigint) => (x * (BPS + bps) + BPS - 1n) / BPS;
const trim = (x: bigint, bps: bigint) => (x * (BPS - bps)) / BPS;

/** Extra interest buffer applied to debt when repaying in full, so accrual between quote and inclusion is covered. */
const ACCRUAL_BUFFER_BPS = 5n;

const effectiveFeeBps = (snap: MarketSnapshot) =>
  BigInt(snap.swapFeeBps + (snap.priceStale ? snap.staleSwapFeeBps : 0));

/** Max leverage Morpho allows, and the cap Skate's slider uses (5 LTV points of headroom). */
export function leverageLimits(lltv: bigint) {
  const l = Number(lltv) / 1e18;
  return { max: 1 / (1 - l), recommendedMax: 1 / (1 - (l - 0.05)) };
}

export function currentLeverage(snap: MarketSnapshot, pos: UserPosition): number {
  return positionMetrics(snap.market, pos, snap.oraclePrice).leverage;
}

export interface IncreasePlan {
  args: OpenArgs;
  preview: Preview;
}

/**
 * Plan an open / increase to `targetLeverage` on the whole position, optionally adding new equity.
 * Exactly one of `addCollateral` / `addLoan` is normally non-zero for a fresh position.
 */
export async function planIncrease(p: {
  snap: MarketSnapshot;
  position: UserPosition;
  addCollateral?: bigint;
  addLoan?: bigint;
  targetLeverage: number;
  slippageBps?: number;
  quoter: Quoter;
}): Promise<IncreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const addC = p.addCollateral ?? 0n;
  const addU = p.addLoan ?? 0n;
  const slip = BigInt(p.slippageBps ?? 30);
  const fee = effectiveFeeBps(snap);
  const L = leverageToBps(p.targetLeverage);
  if (L < BPS) throw new Error("Leverage must be at least 1x");

  // Value terms in USDG raw units. eq is the equity the position will have before this action's swap fees.
  const baseCollateral = position.collateral + addC;
  const V0 = collateralValue(baseCollateral, snap.oraclePrice);
  const eq = V0 - position.debt + addU;
  if (eq <= 0n) throw new Error("Position has no equity");

  // X·P = (L·eq − V0)(1−f) / (1 − f + L·f), all in bps.
  const num = (L * eq) / BPS - V0;
  if (num <= 0n && addU === 0n) throw new Error("Target leverage is not above the current leverage");
  const extraValue = num > 0n ? (num * (BPS - fee) * BPS) / ((BPS - fee) * BPS + L * fee) : 0n;
  const minCollateralOut = mulDivDown(extraValue, ORACLE_PRICE_SCALE, snap.oraclePrice);

  // USDG needed to buy exactly minCollateralOut, plus a slippage buffer. USDG equity covers part of it.
  const needed = await quoter.quoteIn(m.loan.address, m.collateral.address, minCollateralOut);
  const withBuffer = bump(needed, slip);
  const borrowAssets = withBuffer > addU ? withBuffer - addU : 0n;
  // If USDG equity alone over-covers the purchase, the swap simply returns more (re-supplied as collateral).

  const out = await quoter.quote(m.loan.address, m.collateral.address, borrowAssets + addU);
  const collateral = baseCollateral + out;
  const debt = position.debt + borrowAssets;
  const swapCost = borrowAssets + addU - collateralValue(out, snap.oraclePrice);

  return {
    args: { equityCollateral: addC, equityLoan: addU, borrowAssets, minCollateralOut },
    preview: { collateral, debt, swapCost, metrics: positionMetrics(m, { collateral, debt }, snap.oraclePrice) },
  };
}

export interface DecreasePlan {
  args: DeleverageArgs;
  preview: Preview;
  /** True when this plan clears all debt. */
  closes: boolean;
}

/** Plan a partial deleverage down to `targetLeverage` (> 1) by selling collateral to repay debt. */
export async function planDecrease(p: {
  snap: MarketSnapshot;
  position: UserPosition;
  targetLeverage: number;
  slippageBps?: number;
  quoter: Quoter;
}): Promise<DecreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const slip = BigInt(p.slippageBps ?? 30);
  const fee = effectiveFeeBps(snap);
  const L = leverageToBps(p.targetLeverage);

  const V = collateralValue(position.collateral, snap.oraclePrice);
  const eq = V - position.debt;
  if (eq <= 0n) throw new Error("Position has no equity");
  // S·P = (V − L·eq) / (1 − L·f)
  const num = V - (L * eq) / BPS;
  if (num <= 0n) throw new Error("Target leverage is not below the current leverage");
  const sellValue = (num * BPS * BPS) / (BPS * BPS - L * fee);
  const collateralToSell = mulDivDown(sellValue, ORACLE_PRICE_SCALE, snap.oraclePrice);

  const expectedOut = await quoter.quote(m.collateral.address, m.loan.address, collateralToSell);
  const minLoanOut = trim(expectedOut, slip);
  // Burn shares worth a little less than the guaranteed USDG so interest accrued before inclusion is covered.
  const repayShares = toSharesDown(
    trim(minLoanOut, ACCRUAL_BUFFER_BPS),
    snap.state.totalBorrowAssets,
    snap.state.totalBorrowShares,
  );
  if (repayShares >= position.borrowShares) {
    const full = await planClose({ snap, position, receive: "collateral", slippageBps: p.slippageBps, quoter });
    return full;
  }

  const collateral = position.collateral - collateralToSell;
  const debt = position.debt - trim(minLoanOut, ACCRUAL_BUFFER_BPS);
  return {
    args: { repayShares, collateralToSell, minLoanOut, withdrawRest: false },
    preview: {
      collateral,
      debt,
      swapCost: collateralValue(collateralToSell, snap.oraclePrice) - expectedOut,
      metrics: positionMetrics(m, { collateral, debt }, snap.oraclePrice),
    },
    closes: false,
  };
}

/**
 * Plan a full close. `receive: "collateral"` sells just enough to repay and returns the rest as the asset;
 * `receive: "loan"` sells everything and returns USDG.
 */
export async function planClose(p: {
  snap: MarketSnapshot;
  position: UserPosition;
  receive: "collateral" | "loan";
  slippageBps?: number;
  quoter: Quoter;
}): Promise<DecreasePlan> {
  const { snap, position, quoter } = p;
  const m = snap.market;
  const slip = BigInt(p.slippageBps ?? 30);
  const debtAtInclusion = bump(position.debt, ACCRUAL_BUFFER_BPS);
  const zero = positionMetrics(m, { collateral: 0n, debt: 0n }, snap.oraclePrice);

  if (p.receive === "loan") {
    const expectedOut = await quoter.quote(m.collateral.address, m.loan.address, position.collateral);
    const minLoanOut = trim(expectedOut, slip);
    if (minLoanOut < debtAtInclusion) throw new Error("Collateral no longer covers the debt");
    return {
      args: { repayShares: position.borrowShares, collateralToSell: maxUint256, minLoanOut, withdrawRest: false },
      preview: {
        collateral: 0n,
        debt: 0n,
        swapCost: collateralValue(position.collateral, snap.oraclePrice) - expectedOut,
        metrics: zero,
      },
      closes: true,
    };
  }

  const sellExact = await quoter.quoteIn(m.collateral.address, m.loan.address, debtAtInclusion);
  let collateralToSell = bump(sellExact, slip);
  if (collateralToSell > position.collateral) collateralToSell = position.collateral;
  return {
    args: {
      repayShares: position.borrowShares,
      collateralToSell,
      minLoanOut: debtAtInclusion,
      withdrawRest: true,
    },
    preview: {
      collateral: 0n,
      debt: 0n,
      swapCost: collateralValue(collateralToSell, snap.oraclePrice) - debtAtInclusion,
      metrics: zero,
    },
    closes: true,
  };
}
