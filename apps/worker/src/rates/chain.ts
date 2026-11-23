import {
  accrue,
  deployments,
  irmAbi,
  marketKey,
  morphoAbi,
  oracleAbi,
  toAssetsDown,
  toAssetsUp,
  type SkateDeployment,
  type SkateMarket,
} from '@skate/sdk';
import type { Address, Hex, PublicClient } from 'viem';
import { ERC20_ABI, mirrorFor, RATE_LIMITS, RATES_CHAIN_ID, targetFor, type RateMirrors, type RateTargets } from './config';
import { curve, decideRateMove, irmError, irmRates, rateToApy, type RateDecision } from './decide';

/** Skate's testnet deployment in @skate/sdk; null until `pnpm sync-deployments` has picked up the Uniswap migration. */
export function ratesDeployment(): SkateDeployment | null {
  return deployments[RATES_CHAIN_ID] ?? null;
}

export interface RateMarketState {
  market: SkateMarket;
  /** The market's key (marketKey): what RATE_TARGETS and RATE_MIRRORS name it by. */
  key: string;
  /** Null when RATE_TARGETS has no entry for the market, or it mirrors a mainnet market. */
  targetApy: number | null;
  /** The Robinhood Chain mainnet market whose supply and borrow it copies (RATE_MIRRORS); null for none. */
  mirror: Hex | null;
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
  /** The keeper's supply (assets, rounded down) and collateral there, and the oracle price (1e36), for a mirror. */
  keeperSupply: bigint;
  keeperCollateral: bigint;
  oraclePrice: bigint;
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
  /** Keys of the markets that couldn't (left out of `markets`). */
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
  mirrors: RateMirrors = {},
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
      failed.push(marketKey(market));
      return [];
    }
    const value = (k: number) => (reads[k] as { result: unknown }).result;
    const stored = value(0) as readonly bigint[];
    const [totalSupply, , totalBorrow, totalBorrowShares, lastUpdate] = stored;
    const storedRateAtTarget = value(1) as bigint;
    const [supplyShares, borrowShares, collateral] = value(2) as readonly [bigint, bigint, bigint];
    const price = value(3) as bigint;

    // Interest since the last interaction, at the IRM's average rate over the gap, booked as Morpho books it: the
    // SDK's accrue, its three-term Taylor series in bigints (an expm1 in floats ran high and lost precision past 2^53:
    // 2026-10-29 D-10).
    const elapsed = block.timestamp > lastUpdate! ? Number(block.timestamp - lastUpdate!) : 0;
    const err = irmError(totalSupply! === 0n ? 0 : Number((totalBorrow! * WAD) / totalSupply!) / 1e18);
    const { rateAtTarget, avgRate } = irmRates(Number(storedRateAtTarget) / 1e18, err, elapsed);
    const booked = accrue(
      { totalSupplyAssets: stored[0]!, totalSupplyShares: stored[1]!, totalBorrowAssets: stored[2]!, totalBorrowShares: stored[3]!, lastUpdate: stored[4]!, fee: stored[5]! },
      BigInt(Math.round(avgRate * 1e18)),
      block.timestamp,
    );
    const supply = booked.totalSupplyAssets;
    const borrow = booked.totalBorrowAssets;
    const utilization = supply === 0n ? 0 : Number((borrow * WAD) / supply) / 1e18;
    const borrowApy = rateToApy(curve(rateAtTarget, irmError(utilization)));

    const keeperDebt = toAssetsUp(borrowShares, borrow, totalBorrowShares!);
    const collateralValue = (collateral * price) / 10n ** 36n;
    const maxDebt = (collateralValue * market.params.lltv * BigInt(Math.round(RATE_LIMITS.maxLtvOfLltv * 1e6))) / WAD / 1_000_000n;
    const keeperCapacity = maxDebt > keeperDebt ? maxDebt - keeperDebt : 0n;

    const key = marketKey(market);
    const mirror = mirrorFor(mirrors, key);
    // A mirrored market's rate follows mainnet's utilization: a target there would fight the copy.
    const targetApy = mirror ? null : targetFor(targets, key);
    const decision =
      targetApy === null
        ? null
        : decideRateMove({ targetApy, rateAtTarget, supply, borrow, keeperDebt, keeperCapacity, keeperUsdg, rampUtilization });
    return [
      {
        market,
        key,
        targetApy,
        mirror,
        rateAtTarget,
        supply,
        borrow,
        utilization,
        borrowApy,
        keeperDebt,
        keeperBorrowShares: borrowShares,
        keeperCapacity,
        keeperSupply: toAssetsDown(supplyShares, supply, booked.totalSupplyShares),
        keeperCollateral: collateral,
        oraclePrice: price,
        decision,
      },
    ];
  });

  return { blockTimestamp: block.timestamp, keeperUsdg, keeperAllowance, markets, failed };
}
