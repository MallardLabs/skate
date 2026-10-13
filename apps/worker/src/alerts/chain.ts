import {
  deployments,
  positionMetrics,
  readMarketSnapshot,
  readPosition,
  type MarketSnapshot,
  type SkateDeployment,
  type UserPosition,
} from '@skate/sdk';
import { createPublicClient, type Address, type PublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { shortError, testnetTransport } from '../keeper/chain';
import { ALERTS_CHAIN_ID } from './config';
import type { PositionHealth } from './rules';

/** Skate's testnet deployment in @skate/sdk; null until `pnpm sync-deployments` has picked up the Uniswap migration. */
export function alertsDeployment(): SkateDeployment | null {
  return deployments[ALERTS_CHAIN_ID] ?? null;
}

/** Testnet client that folds concurrent reads into Multicall3 calls (a few hundred position reads per call). */
export function alertsClient(env: Env): PublicClient {
  return createPublicClient({
    chain: robinhoodTestnet,
    transport: testnetTransport(env),
    batch: { multicall: { batchSize: 32_768 } },
  });
}

export interface HealthReading {
  /** Per address, one entry for every market that could be read, with or without a position. */
  byAddress: Map<Address, PositionHealth[]>;
  errors: string[];
}

/** Reads every market once, then each address's position in it, all through batched multicalls. */
export async function readHealth(client: PublicClient, d: SkateDeployment, addresses: readonly Address[]): Promise<HealthReading> {
  const errors: string[] = [];
  const snapshots = await Promise.allSettled(d.markets.map((m) => readMarketSnapshot(client, d, m)));
  const snaps: MarketSnapshot[] = [];
  snapshots.forEach((r, i) => {
    if (r.status === 'fulfilled') snaps.push(r.value);
    else errors.push(`${d.markets[i]!.symbol}: ${shortError(r.reason)}`);
  });

  const byAddress = new Map<Address, PositionHealth[]>();
  await Promise.all(
    addresses.map(async (address) => {
      const reads = await Promise.allSettled(snaps.map((snap) => readPosition(client, d, snap, address)));
      const out: PositionHealth[] = [];
      reads.forEach((r, i) => {
        if (r.status === 'fulfilled') out.push(toHealth(snaps[i]!, r.value));
        else errors.push(`${snaps[i]!.market.symbol} ${address}: ${shortError(r.reason)}`);
      });
      byAddress.set(address, out);
    }),
  );
  return { byAddress, errors };
}

function toHealth(snap: MarketSnapshot, p: UserPosition): PositionHealth {
  const m = positionMetrics(snap.market, { collateral: p.collateral, debt: p.debt }, snap.oraclePrice);
  return {
    symbol: snap.market.symbol,
    open: p.collateral > 0n || p.debt > 0n,
    healthFactor: m.healthFactor,
    leverage: m.leverage,
    distanceToLiquidation: m.distanceToLiquidation,
  };
}

/** Open positions of one address, for /status. Throws when nothing could be read. */
export async function readOpenPositions(env: Env, address: Address): Promise<PositionHealth[]> {
  const d = alertsDeployment();
  if (!d) throw new Error(`no Skate deployment for chain ${ALERTS_CHAIN_ID}`);
  const { byAddress, errors } = await readHealth(alertsClient(env), d, [address]);
  const all = byAddress.get(address) ?? [];
  if (!all.length && errors.length) throw new Error(errors[0]);
  return all.filter((p) => p.open);
}
