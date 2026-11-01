// The chains the keeper's per-chain steps (trims, chunk fills) and the alerts run on: Robinhood Chain testnet, the
// original, and Base Sepolia, the mirror of Base mainnet's stock markets. Each step takes one of these instead of a
// fixed chain, and keeps its KEEPER KV state under the chain's prefix (chainStore).
import { baseSepolia } from '@skate/sdk';
import { createPublicClient, type Chain, type Hex, type PrivateKeyAccount, type PublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import type { KeeperStore } from '../state';
import { keeperTransport, rpcList, signingUrl } from './chain';
import { DEFAULT_BASE_SEPOLIA_RPC, DEFAULT_TESTNET_RPC } from './config';
import type { OpsAlert } from './ops';
import { normalizePrivateKey } from './run';
import { keeperSender, signAndSend, type Sender } from './send';

export interface KeeperChain {
  id: number;
  chain: Chain;
  /** What operator alerts and logs call it. */
  name: string;
  /** Its KEEPER KV keys' prefix: none on Robinhood Chain testnet, whose keys predate other chains. */
  kvPrefix: string;
  /** Read RPCs, tried in order. */
  readUrls(env: Env): string[];
  /**
   * The one RPC the keeper reads signing state from and sends through (keeper/chain.ts signingUrl): never a
   * third-party fallback.
   */
  signingUrl(env: Env): string;
  /**
   * The RPCs signing may fall back to, in order (the signing URL first). Robinhood Chain testnet: the signing URL only.
   * Base Sepolia: every listed RPC, since Base's own refuses Cloudflare's egress about half the time; a testnet mirror
   * risks no more than a send that fails (gas and fees stay capped).
   */
  signingUrls(env: Env): string[];
  /** The widest eth_getLogs span the signing RPC answers, and the least a scan backs off to before giving up. */
  logSpan: bigint;
  minLogSpan: bigint;
  /** Log scans with no cursor yet start at the deployment's block rather than the chain's first. */
  logsFromDeployment: boolean;
  /** A rate keeper borrows here and needs its loan tokens back (trimsReserve keeps them from the trims). */
  rateKeeper: boolean;
  /** The keeper may mint the loan token (a testnet mock) when it's short, rather than wait. */
  mintsLoan: boolean;
  /** The key chunk fills go out from. */
  fillKey(env: Env): Hex | null;
  /** How often the signing client polls for receipts: a few times a block. */
  pollingMs: number;
  /**
   * The hour (UTC) each Friday from which the chain's stock feeds have stopped for the weekend, when that comes before
   * the factory's session close (Saturday 00:00 UTC): chunk fills on its session markets wait from then (chunks/run.ts
   * holdReason). Null where the feeds publish until the close.
   */
  fridayFeedsStopUtcHour: number | null;
  /** The least tip (wei per gas) its sends carry where the sequencer orders by tip (keeper/send.ts keeperSender); null: none. */
  minTipWei: bigint | null;
}

export const ROBINHOOD_TESTNET: KeeperChain = {
  id: robinhoodTestnet.id,
  chain: robinhoodTestnet,
  name: 'Robinhood Chain testnet',
  kvPrefix: '',
  readUrls: (env) => rpcList(env.TESTNET_RPC_URL, DEFAULT_TESTNET_RPC),
  signingUrl: (env) => signingUrl(env),
  signingUrls: (env) => [signingUrl(env)],
  // The first-party RPC answers eth_getLogs over at most 10M blocks.
  logSpan: 10_000_000n,
  minLogSpan: 100_000n,
  logsFromDeployment: false,
  rateKeeper: true,
  mintsLoan: false,
  // KEEPER_FILL_PK when set: a flood of orders can only spend its ETH.
  fillKey: (env) => normalizePrivateKey(env.KEEPER_FILL_PK) ?? normalizePrivateKey(env.KEEPER_PK),
  pollingMs: 500,
  // Robinhood's stock feeds publish 24/5, to the factory's close.
  fridayFeedsStopUtcHour: null,
  // Its sequencer is first come, first served.
  minTipWei: null,
};

export const BASE_SEPOLIA: KeeperChain = {
  id: baseSepolia.id,
  chain: baseSepolia,
  name: 'Base Sepolia',
  kvPrefix: `${baseSepolia.id}:`,
  readUrls: (env) => rpcList(env.BASE_SEPOLIA_RPC_URL || DEFAULT_BASE_SEPOLIA_RPC, DEFAULT_BASE_SEPOLIA_RPC),
  signingUrl: (env) => rpcList(env.BASE_SEPOLIA_RPC_URL || DEFAULT_BASE_SEPOLIA_RPC, DEFAULT_BASE_SEPOLIA_RPC)[0]!,
  signingUrls: (env) => rpcList(env.BASE_SEPOLIA_RPC_URL || DEFAULT_BASE_SEPOLIA_RPC, DEFAULT_BASE_SEPOLIA_RPC),
  // Base Sepolia's own RPC answers eth_getLogs over 200 blocks at most: three windows a run read 600 blocks, twenty
  // minutes of the chain's 30 a minute, well ahead of it (2026-10-29 D-28).
  logSpan: 200n,
  minLogSpan: 200n,
  logsFromDeployment: true,
  rateKeeper: false,
  mintsLoan: true,
  // The mirror deploy named KEEPER_PK's address as the factory's keeper.
  fillKey: (env) => normalizePrivateKey(env.KEEPER_PK),
  pollingMs: 1_000,
  // Coinbase's stock feeds stop on Friday about 20:00 UTC (docs/base-mirror.md), four hours before the factory's
  // session closes; the oracle is frozen meanwhile while the tokens trade on (2026-10-29 audit, T-01).
  fridayFeedsStopUtcHour: 20,
  // Base's sequencer orders by tip, and a send nobody tips past blocks every later nonce: 0.001 gwei at least, a
  // thousandth of the fee cap (2026-10-29 audit, lead b).
  minTipWei: 1_000_000n,
};

export const KEEPER_CHAINS: readonly KeeperChain[] = [ROBINHOOD_TESTNET, BASE_SEPOLIA];

export function keeperChain(chainId: number): KeeperChain | null {
  return KEEPER_CHAINS.find((c) => c.id === chainId) ?? null;
}

/**
 * A sender for `account` on `chain`'s signing RPC (keeper/send.ts), and the client its reads and receipts go through:
 * what keeper/run.ts signingSender is on Robinhood Chain testnet, for any chain.
 */
export function chainSigningSender(env: Env, account: PrivateKeyAccount, chain: KeeperChain): { client: PublicClient; send: Sender } {
  const urls = chain.signingUrls(env);
  const client = createPublicClient({ chain: chain.chain, transport: keeperTransport(urls), pollingInterval: chain.pollingMs }) as PublicClient;
  return { client, send: keeperSender(client, account.address, signAndSend(client, account, chain.chain), chain.minTipWei) };
}

/** A client over `chain`'s read RPCs, for reads that lead to no signature. */
export function chainReadClient(env: Env, chain: KeeperChain, batch = false): PublicClient {
  return createPublicClient({ chain: chain.chain, transport: keeperTransport(chain.readUrls(env), batch) }) as PublicClient;
}

/** `store` with every key under `chain`'s prefix, so two chains' cursors, indexes and gates never share a key. */
export function chainStore(store: KeeperStore, chain: KeeperChain): KeeperStore {
  if (!chain.kvPrefix) return store;
  const k = (key: string) => chain.kvPrefix + key;
  return {
    durable: store.durable,
    get: (key) => store.get(k(key)),
    put: (key, value, ttl) => store.put(k(key), value, ttl),
    delete: (key) => store.delete(k(key)),
  };
}

/** Operator alerts from a step on `chain`, named after it unless it's the original. */
export function chainAlerts(chain: KeeperChain, alerts: readonly OpsAlert[]): OpsAlert[] {
  return chain.kvPrefix ? alerts.map((a) => ({ ...a, text: `${chain.name}: ${a.text}` })) : [...alerts];
}

/** A step's log tag: `[trims]` on the original chain, `[trims 84532]` elsewhere. */
export const chainTag = (step: string, chain: KeeperChain) => (chain.kvPrefix ? `[${step} ${chain.id}]` : `[${step}]`);
