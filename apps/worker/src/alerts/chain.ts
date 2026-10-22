import {
  accountAbi,
  accountFactoryAbi,
  deployments,
  morphoAbi,
  positionMetrics,
  predictAccount,
  readMarketSnapshot,
  readPosition,
  type MarketSnapshot,
  type SkateDeployment,
  type UserPosition,
} from '@skate/sdk';
import { createPublicClient, type Address, type PublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { publicTransport } from '../http';
import { shortError, testnetTransport } from '../keeper/chain';
import { DEFAULT_TESTNET_RPC } from '../keeper/config';
import { ALERTS_CHAIN_ID } from './config';
import type { PositionHealth } from './rules';

/** Skate's testnet deployment in @skate/sdk; null until `pnpm sync-deployments` has picked up the Uniswap migration. */
export function alertsDeployment(): SkateDeployment | null {
  return deployments[ALERTS_CHAIN_ID] ?? null;
}

/** Folds concurrent reads into Multicall3 calls (a few hundred position reads per call). */
const MULTICALL = { multicall: { batchSize: 32_768 } };

/** Testnet client for the alerts cron: the keeper's transport, with its retries. */
export function alertsClient(env: Env): PublicClient {
  return createPublicClient({ chain: robinhoodTestnet, transport: testnetTransport(env), batch: MULTICALL });
}

/** Testnet client for reads a request waits on (/status, link signatures): no retries (see publicTransport). */
export function alertsReader(env: Env): PublicClient {
  return createPublicClient({
    chain: robinhoodTestnet,
    transport: publicTransport(env.TESTNET_RPC_URL || DEFAULT_TESTNET_RPC),
    batch: MULTICALL,
  }) as PublicClient;
}

/**
 * Account factories older than the previous one whose accounts may still hold positions, newest first (the deployment
 * lists them from account v9 on; absent before).
 */
type OlderFactories = readonly { factory: Address; version?: number | string }[];
const olderFactories = (d: SkateDeployment): OlderFactories =>
  (d as SkateDeployment & { olderAccountFactories?: OlderFactories }).olderAccountFactories ?? [];

/**
 * The addresses that can hold `wallet`'s positions on Morpho, computed offline: its skate9 account, its account on the
 * previous version (until its owner moves it), then the wallet itself (positions from before accounts existed).
 * Accounts on older factories need a read; see readHealth.
 */
export function holdersOf(d: Pick<SkateDeployment, 'accounts' | 'previousAccounts'>, wallet: Address): Address[] {
  const out: Address[] = [];
  if (d.accounts) out.push(predictAccount(d.accounts, wallet));
  if (d.previousAccounts) out.push(predictAccount(d.previousAccounts, wallet));
  out.push(wallet);
  return out;
}

export interface HealthReading {
  /** Per wallet, one entry for every market that could be read for all its holders, with or without a position. */
  byAddress: Map<Address, PositionHealth[]>;
  /** For the run's log: market symbols and errors, no addresses. */
  errors: string[];
}

/**
 * Reads every market once, then each wallet's holders' positions in it (all through batched multicalls), and reports
 * per market the least healthy open position any holder has there, or a closed reading when none has one. A market
 * where any holder can't be read is left out, so its alert state is kept rather than reset.
 */
export async function readHealth(client: PublicClient, d: SkateDeployment, wallets: readonly Address[]): Promise<HealthReading> {
  const errors: string[] = [];
  const snapshots = await Promise.allSettled(d.markets.map((m) => readMarketSnapshot(client, d, m)));
  const snaps: MarketSnapshot[] = [];
  snapshots.forEach((r, i) => {
    if (r.status === 'fulfilled') snaps.push(r.value);
    else errors.push(`${d.markets[i]!.symbol}: ${shortError(r.reason)}`);
  });

  const older = olderFactories(d);
  const byAddress = new Map<Address, PositionHealth[]>();
  await Promise.all(
    wallets.map(async (wallet) => {
      let holders = holdersOf(d, wallet);
      if (older.length) {
        try {
          const accounts = await Promise.all(
            older.map(({ factory }) => client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'accountOf', args: [wallet] })),
          );
          holders = [...holders.slice(0, -1), ...accounts, wallet];
        } catch (err) {
          // One of them could be the account at risk: report nothing, so every market keeps its state.
          errors.push(`older accounts: ${shortError(err)}`);
          byAddress.set(wallet, []);
          return;
        }
      }
      const perMarket = await Promise.all(
        snaps.map(async (snap): Promise<PositionHealth | null> => {
          const reads = await Promise.allSettled(holders.map((h) => readPosition(client, d, snap, h)));
          const failed = reads.find((r): r is PromiseRejectedResult => r.status === 'rejected');
          if (failed) {
            errors.push(`${snap.market.symbol}: ${shortError(failed.reason)}`);
            return null;
          }
          const healths = reads.map((r) => toHealth(snap, (r as PromiseFulfilledResult<UserPosition>).value));
          const open = healths.map((h, i) => ({ h, i })).filter(({ h }) => h.open);
          if (!open.length) return healths[0]!;
          const { h, i } = open.reduce((a, b) => (b.h.healthFactor < a.h.healthFactor ? b : a));
          const holder = holders[i]!;
          if (holder === wallet || !snap.trims || !Number.isFinite(h.healthFactor)) return h;
          return (await trimsAllowed(client, d, snap, holder)) ? { ...h, trimsAt: trimLine(snap) } : h;
        }),
      );
      byAddress.set(wallet, perMarket.filter((p): p is PositionHealth => p !== null));
    }),
  );
  return { byAddress, errors };
}

/** Health where the market's trims start: Morpho's LLTV over the trim contract's preLltv. */
const trimLine = (snap: MarketSnapshot): number => Number(snap.market.params.lltv) / Number(snap.trims!.preLltv);

/**
 * Whether the market's trim contract can act on `account`: Morpho authorizes it and the account hasn't turned trims
 * off, as the trimmer checks. A read that fails counts as allowed, so the alert comes early rather than late.
 */
async function trimsAllowed(client: PublicClient, d: SkateDeployment, snap: MarketSnapshot, account: Address): Promise<boolean> {
  const [authorized, off] = await Promise.allSettled([
    client.readContract({ address: d.morpho, abi: morphoAbi, functionName: 'isAuthorized', args: [account, snap.trims!.address] }),
    client.readContract({ address: account, abi: accountAbi, functionName: 'trimsOff', args: [snap.market.id] }),
  ]);
  if (authorized.status === 'fulfilled' && !authorized.value) return false;
  return !(off.status === 'fulfilled' && off.value);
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

/** Open positions of a wallet (any holder), for /status. Throws when nothing could be read. */
export async function readOpenPositions(
  env: Env,
  wallet: Address,
  deps: { client?: PublicClient; deployment?: SkateDeployment } = {},
): Promise<PositionHealth[]> {
  const d = deps.deployment ?? alertsDeployment();
  if (!d) throw new Error(`no Skate deployment for chain ${ALERTS_CHAIN_ID}`);
  const { byAddress, errors } = await readHealth(deps.client ?? alertsReader(env), d, [wallet]);
  const all = byAddress.get(wallet) ?? [];
  if (!all.length && errors.length) throw new Error(errors[0]);
  return all.filter((p) => p.open);
}
