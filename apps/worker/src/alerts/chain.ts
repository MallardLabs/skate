import {
  accountAbi,
  deployments,
  isPriced,
  morphoAbi,
  positionMetrics,
  predictAccount,
  readMarketSnapshot,
  readPosition,
  type MarketSnapshot,
  type SkateDeployment,
  type UserPosition,
} from '@skate/sdk';
import { createPublicClient, numberToHex, shouldThrow, type Address, type PublicClient, type Transport } from 'viem';
import type { Env } from '../env';
import { publicTransport } from '../http';
import { keeperTransport, shortError } from '../keeper/chain';
import { keeperChain, ROBINHOOD_TESTNET, type KeeperChain } from '../keeper/chains';
import { ALERTS_CHAIN_ID, ALERTS_CHAIN_IDS } from './config';
import type { PositionHealth } from './rules';

/** Skate's Robinhood Chain testnet deployment in @skate/sdk; null until `pnpm sync-deployments` has picked it up. */
export function alertsDeployment(): SkateDeployment | null {
  return deployments[ALERTS_CHAIN_ID] ?? null;
}

/** Every chain alerts watch (ALERTS_CHAIN_IDS) that has a deployment in @skate/sdk, with it. */
export function alertsChains(): { chain: KeeperChain; d: SkateDeployment }[] {
  return ALERTS_CHAIN_IDS.flatMap((id) => {
    const chain = keeperChain(id);
    const d = deployments[id];
    return chain && d ? [{ chain, d }] : [];
  });
}

/** Folds concurrent reads into Multicall3 calls (a few hundred position reads per call). */
const MULTICALL = { multicall: { batchSize: 32_768 } };

/**
 * A chain's client for the alerts cron: the keeper's transport over its read RPCs, with its retries. Health readings
 * trust that list, as every display read does: the operator chose those providers, and a reading signs nothing. An
 * entry that answers for another chain is refused (http.ts chainChecked), as for every public read.
 */
export function alertsClient(env: Env, chain: KeeperChain = ROBINHOOD_TESTNET): PublicClient {
  return createPublicClient({ chain: chain.chain, transport: keeperTransport(chain.readUrls(env), false, true), batch: MULTICALL }) as PublicClient;
}

/** A chain's client for reads a request waits on (/status): no retries (see publicTransport), the same trust as above. */
export function alertsReader(env: Env, chain: KeeperChain = ROBINHOOD_TESTNET): PublicClient {
  return createPublicClient({ chain: chain.chain, transport: publicTransport(chain.readUrls(env).join(',')), batch: MULTICALL }) as PublicClient;
}

/**
 * The gas each signature check's eth_call may use. An ERC-6492 signature carries a factory call the check runs first
 * (deploying the wallet), and anyone can send one: this keeps what it can cost the RPC small. A smart wallet's deploy
 * and isValidSignature take a few hundred thousand.
 */
export const VERIFY_GAS = 3_000_000n;

/**
 * A client over one of `chain`'s read RPCs (`url`) alone, with no retries, for deciding whether a contract wallet signed
 * (ERC-1271, ERC-6492). routes.ts signatureValid takes the chain's own RPC's answer (the first read URL), else two of
 * the others agreeing, so no single third-party fallback says yes. Never the keeper's private RPC: anyone can ask for a
 * check, and that quota is the keeper's. Every eth_call it makes carries VERIFY_GAS (viem's verifyMessage takes no gas
 * of its own). `onFailure` hears of each request that failed for a reason other than a revert (the RPC down or
 * refusing, a timeout, gas running out): viem's verifyMessage turns those into "not signed", which they aren't.
 */
export function alertsVerifier(url: string, chain: KeeperChain = ROBINHOOD_TESTNET, onFailure?: () => void): PublicClient {
  return createPublicClient({ chain: chain.chain, transport: gasCapped(publicTransport(url), VERIFY_GAS, onFailure) }) as PublicClient;
}

/** `transport` with every eth_call's gas set to `gas`, telling `onFailure` of each request that failed short of a revert. */
function gasCapped(transport: Transport, gas: bigint, onFailure?: () => void): Transport {
  return (params) => {
    const t = transport(params);
    const request = (async (args: Parameters<typeof t.request>[0], options?: Parameters<typeof t.request>[1]) => {
      const p = args.params as unknown[] | undefined;
      const capped = args.method === 'eth_call' && Array.isArray(p) && p[0] && typeof p[0] === 'object';
      try {
        return await t.request(capped ? { ...args, params: [{ ...(p![0] as object), gas: numberToHex(gas) }, ...p!.slice(1)] } : args, options);
      } catch (err) {
        if (!shouldThrow(err as Error)) onFailure?.();
        throw err;
      }
    }) as typeof t.request;
    return { ...t, request };
  };
}

/**
 * The addresses that can hold `wallet`'s positions on Morpho, computed offline: its skate9 account, its account on the
 * previous version (until its owner moves it), its accounts on older versions the deployment still lists, then the
 * wallet itself (positions from before accounts existed).
 */
export function holdersOf(d: Pick<SkateDeployment, 'accounts' | 'previousAccounts' | 'olderAccounts'>, wallet: Address): Address[] {
  const out: Address[] = [];
  if (d.accounts) out.push(predictAccount(d.accounts, wallet));
  if (d.previousAccounts) out.push(predictAccount(d.previousAccounts, wallet));
  for (const older of d.olderAccounts ?? []) out.push(predictAccount(older, wallet));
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
 * where any holder can't be read is left out, so its alert state is kept rather than reset. On a chain other than
 * Robinhood Chain testnet each reading's `key` names the chain, so its alert state never mixes with another chain's.
 */
export async function readHealth(
  client: PublicClient,
  d: SkateDeployment,
  wallets: readonly Address[],
  chain: KeeperChain = ROBINHOOD_TESTNET,
): Promise<HealthReading> {
  const keyed = (p: PositionHealth): PositionHealth => (chain.kvPrefix ? { ...p, key: `${chain.id}:${p.symbol}` } : p);
  const errors: string[] = [];
  const snapshots = await Promise.allSettled(d.markets.map((m) => readMarketSnapshot(client, d, m)));
  const snaps: MarketSnapshot[] = [];
  snapshots.forEach((r, i) => {
    // A market whose oracle or feed can't price it has no health to judge: left out like one that couldn't be read.
    if (r.status === 'fulfilled' && isPriced(r.value)) snaps.push(r.value);
    else errors.push(`${d.markets[i]!.symbol}: ${r.status === 'rejected' ? shortError(r.reason) : 'no oracle price'}`);
  });

  const byAddress = new Map<Address, PositionHealth[]>();
  await Promise.all(
    wallets.map(async (wallet) => {
      const holders = holdersOf(d, wallet);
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
          if (holder === wallet || !Number.isFinite(h.healthFactor)) return h;
          if (snap.trims) return (await trimsAllowed(client, d, snap, holder, snap.trims.address)) ? { ...h, trimsAt: trimLine(snap) } : h;
          // Trims the snapshot couldn't read, or a contract the deployment doesn't pin yet (as after a retune), may
          // still act: the alert keeps its margin over the earliest line any trim contract may start at (2026-10-29
          // final review, F-03).
          if (snap.trimsUnknown && (await trimsAllowed(client, d, snap, holder))) return { ...h, trimsAt: earliestTrimLine(snap), trimsUnknown: true };
          return h;
        }),
      );
      byAddress.set(wallet, perMarket.filter((p): p is PositionHealth => p !== null).map(keyed));
    }),
  );
  return { byAddress, errors };
}

/** Health where the market's trims start: Morpho's LLTV over the trim contract's preLltv. */
const trimLine = (snap: MarketSnapshot): number => Number(snap.market.params.lltv) / Number(snap.trims!.preLltv);

/** How far under the LLTV the factory lets a trim contract start (SkateAccountFactory.MAX_TRIM_EARLY, WAD), v10 and v11. */
export const MAX_TRIM_EARLY = 3n * 10n ** 16n;

/** The highest health trims may start at on the market, whatever contract the factory lists: the earliest line it allows. */
const earliestTrimLine = (snap: MarketSnapshot): number => {
  const lltv = snap.market.params.lltv;
  return Number(lltv) / Number(lltv - MAX_TRIM_EARLY);
};

/**
 * Whether the market's trim contract (`trimmer`; unknown when undefined) can act on `account`: Morpho authorizes it and
 * the account hasn't turned trims off, as the trimmer checks. A read that fails counts as allowed, so the alert comes
 * early rather than late; so does an unknown trimmer's authorization.
 */
async function trimsAllowed(client: PublicClient, d: SkateDeployment, snap: MarketSnapshot, account: Address, trimmer?: Address): Promise<boolean> {
  const [authorized, off] = await Promise.allSettled([
    trimmer ? client.readContract({ address: d.morpho, abi: morphoAbi, functionName: 'isAuthorized', args: [account, trimmer] }) : Promise.resolve(true),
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

export interface OpenPositions {
  positions: PositionHealth[];
  /** Some market couldn't be read, so a position may be missing from `positions`. */
  incomplete: boolean;
}

/**
 * Open positions of a wallet (any holder) on every chain alerts watch, for /status. Throws when nothing could be read.
 * `deps` reads one deployment through one client instead (tests).
 */
export async function readOpenPositions(
  env: Env,
  wallet: Address,
  deps: { client?: PublicClient; deployment?: SkateDeployment } = {},
): Promise<OpenPositions> {
  const targets = deps.deployment ? [{ chain: ROBINHOOD_TESTNET, d: deps.deployment }] : alertsChains();
  if (!targets.length) throw new Error(`no Skate deployment for chains ${ALERTS_CHAIN_IDS.join(', ')}`);
  const reads = await Promise.all(targets.map(({ chain, d }) => readHealth(deps.client ?? alertsReader(env, chain), d, [wallet], chain)));
  const all = reads.flatMap((r) => r.byAddress.get(wallet) ?? []);
  const errors = reads.flatMap((r) => r.errors);
  if (!all.length && errors.length) throw new Error(errors[0]);
  return { positions: all.filter((p) => p.open), incomplete: errors.length > 0 };
}
