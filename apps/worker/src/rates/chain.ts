import {
  deployments,
  irmAbi,
  morphoAbi,
  oracleAbi,
  toAssetsUp,
  type SkateDeployment,
  type SkateMarket,
} from '@skate/sdk';
import type { Address, PublicClient } from 'viem';
import { ERC20_ABI, RATE_LIMITS, RATES_CHAIN_ID, targetFor, type RateTargets } from './config';
import { curve, decideRateMove, irmError, irmRates, rateToApy, type RateDecision } from './decide';

/** Skate's testnet deployment in @skate/sdk; null until `pnpm sync-deployments` has picked up the Uniswap migration. */
export function ratesDeployment(): SkateDeployment | null {
  return deployments[RATES_CHAIN_ID] ?? null;
}

export interface RateMarketState {
  market: SkateMarket;
  /** Null when RATE_TARGETS has no entry for the market. */
  targetApy: number | null;
  /** The IRM's rate at target now, per second. */
  rateAtTarget: number;
  /** Totals accrued to the latest block, USDG raw. */
  supply: bigint;
  borrow: bigint;
  utilization: number;
  /** What borrowers pay from the next interaction on. */
  borrowApy: number;
  keeperDebt: bigint;
  keeperBorrowShares: bigint;
  keeperCapacity: bigint;
  /** decideRateMove's verdict with the keeper's USDG as it stood at the read (null without a target). */
  decision: RateDecision | null;
}

export interface RatesSnapshot {
  blockTimestamp: bigint;
  keeperUsdg: bigint;
  /** The keeper's USDG allowance to Morpho, for repaying. */
  keeperAllowance: bigint;
  /** The markets that could be read. */
  markets: RateMarketState[];
  /** Symbols of the markets that couldn't (left out of `markets`). */
  failed: string[];
}

const WAD = 10n ** 18n;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;

/**
 * Reads every market's totals, the IRM's stored rate at target, the oracle price and the keeper's position in one
 * Multicall3 batch, then brings them to the latest block the way Morpho and the IRM would at the next interaction. A
 * market any of whose reads fails (its oracle reverting, say) is left out and named in `failed`; the others go on.
 * `keeper` null = no keeper key: positions read as empty.
 */
export async function readRates(
  client: PublicClient,
  d: SkateDeployment,
  targets: RateTargets,
  keeper: Address | null,
  rampUtilization: number | null = null,
): Promise<RatesSnapshot> {
  const who = keeper ?? ZERO;
  const [block, results, balances] = await Promise.all([
    client.getBlock({ blockTag: 'latest' }),
    client.multicall({
      allowFailure: true,
      contracts: d.markets.flatMap((m) => [
        { address: d.morpho, abi: morphoAbi, functionName: 'market', args: [m.id] } as const,
        { address: d.irm, abi: irmAbi, functionName: 'rateAtTarget', args: [m.id] } as const,
        { address: d.morpho, abi: morphoAbi, functionName: 'position', args: [m.id, who] } as const,
        { address: m.params.oracle, abi: oracleAbi, functionName: 'price' } as const,
      ]),
    }),
    client.multicall({
      allowFailure: false,
      contracts: [
        { address: d.usdg, abi: ERC20_ABI, functionName: 'balanceOf', args: [who] },
        { address: d.usdg, abi: ERC20_ABI, functionName: 'allowance', args: [who, d.morpho] },
      ],
    }),
  ]);
  const [keeperUsdg, keeperAllowance] = balances as readonly [bigint, bigint];
  const failed: string[] = [];

  const markets = d.markets.flatMap((market, i): RateMarketState[] => {
    const reads = results.slice(4 * i, 4 * i + 4);
    if (reads.some((r) => r.status !== 'success')) {
      failed.push(market.symbol);
      return [];
    }
    const value = (k: number) => (reads[k] as { result: unknown }).result;
    const [totalSupply, , totalBorrow, totalBorrowShares, lastUpdate] = value(0) as readonly bigint[];
    const storedRateAtTarget = value(1) as bigint;
    const [, borrowShares, collateral] = value(2) as readonly [bigint, bigint, bigint];
    const price = value(3) as bigint;

    // Interest since the last interaction, at the IRM's average rate over the gap (as Morpho will book it).
    const elapsed = block.timestamp > lastUpdate! ? Number(block.timestamp - lastUpdate!) : 0;
    const err = irmError(totalSupply! === 0n ? 0 : Number((totalBorrow! * WAD) / totalSupply!) / 1e18);
    const { rateAtTarget, avgRate } = irmRates(Number(storedRateAtTarget) / 1e18, err, elapsed);
    const growth = Math.expm1(avgRate * elapsed);
    const interest = BigInt(Math.floor(Number(totalBorrow!) * growth));
    const supply = totalSupply! + interest;
    const borrow = totalBorrow! + interest;
    const utilization = supply === 0n ? 0 : Number((borrow * WAD) / supply) / 1e18;
    const borrowApy = rateToApy(curve(rateAtTarget, irmError(utilization)));

    const keeperDebt = toAssetsUp(borrowShares, borrow, totalBorrowShares!);
    const collateralValue = (collateral * price) / 10n ** 36n;
    const maxDebt = (collateralValue * market.params.lltv * BigInt(Math.round(RATE_LIMITS.maxLtvOfLltv * 1e6))) / WAD / 1_000_000n;
    const keeperCapacity = maxDebt > keeperDebt ? maxDebt - keeperDebt : 0n;

    const targetApy = targetFor(targets, market.symbol);
    const decision =
      targetApy === null
        ? null
        : decideRateMove({ targetApy, rateAtTarget, supply, borrow, keeperDebt, keeperCapacity, keeperUsdg, rampUtilization });
    return [
      {
        market,
        targetApy,
        rateAtTarget,
        supply,
        borrow,
        utilization,
        borrowApy,
        keeperDebt,
        keeperBorrowShares: borrowShares,
        keeperCapacity,
        decision,
      },
    ];
  });

  return { blockTimestamp: block.timestamp, keeperUsdg, keeperAllowance, markets, failed };
}
