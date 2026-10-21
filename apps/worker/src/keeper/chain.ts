import { createPublicClient, fallback, http, type Address, type PublicClient } from 'viem';
import { robinhood, robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { errorMessage } from '../http';
import type { FeedKey, FeedReading } from '../types';
import { DEFAULT_MAINNET_RPC, DEFAULT_TESTNET_RPC, FEED_ABI, FEED_KEYS, MAINNET_FEEDS, testnetFeeds } from './config';
import type { RoundData } from './decide';

const RPC_TIMEOUT_MS = 10_000;

/**
 * `*_RPC_URL` vars accept a comma-separated list, tried in order. Robinhood's public RPCs intermittently reject
 * requests from Cloudflare egress ("RPC Request failed"), so production lists dRPC / thirdweb as fallbacks.
 */
function rpcTransport(urls: string | undefined, fallbackUrl: string, batch = false) {
  const list = (urls || fallbackUrl).split(',').map((u) => u.trim()).filter(Boolean);
  const transports = list.map((u) => http(u, { timeout: RPC_TIMEOUT_MS, retryCount: 1, batch }));
  return transports.length === 1 ? transports[0]! : fallback(transports, { retryCount: 1 });
}

export function mainnetClient(env: Env): PublicClient {
  return createPublicClient({ chain: robinhood, transport: rpcTransport(env.MAINNET_RPC_URL, DEFAULT_MAINNET_RPC) });
}

export function testnetTransport(env: Env) {
  return rpcTransport(env.TESTNET_RPC_URL, DEFAULT_TESTNET_RPC);
}

/** `batch`: send each tick's calls as one JSON-RPC batch, for reads that fan out into many calls at once. */
export function testnetClient(env: Env, batch = false): PublicClient {
  return createPublicClient({ chain: robinhoodTestnet, transport: rpcTransport(env.TESTNET_RPC_URL, DEFAULT_TESTNET_RPC, batch) });
}

export interface FeedSnapshot {
  key: FeedKey;
  /** Null when there is no mainnet feed to mirror (see MAINNET_FEEDS). */
  mainnetAddress: Address | null;
  testnetAddress: Address | null;
  mainnet: RoundData | null;
  testnet: RoundData | null;
  error?: string;
}

export interface FeedsSnapshot {
  feeds: FeedSnapshot[];
  /** Latest testnet block timestamp (seconds); null if the testnet RPC failed. */
  testnetBlockTimestamp: bigint | null;
}

/** One Multicall3 batch per chain: latestRoundData() + decimals() for every feed, plus the latest testnet block. */
export async function readFeeds(env: Env): Promise<FeedsSnapshot> {
  const testAddrs = testnetFeeds(env);
  const testKeys = FEED_KEYS.filter((k) => testAddrs[k]);
  const mainKeys = FEED_KEYS.filter((k) => MAINNET_FEEDS[k]);

  const [mainRes, testRes, blockRes] = await Promise.allSettled([
    readRounds(mainnetClient(env), mainKeys.map((k) => MAINNET_FEEDS[k]!)),
    testKeys.length ? readRounds(testnetClient(env), testKeys.map((k) => testAddrs[k]!)) : Promise.resolve([]),
    testKeys.length ? testnetClient(env).getBlock({ blockTag: 'latest' }) : Promise.resolve(null),
  ]);

  const feeds = FEED_KEYS.map((key): FeedSnapshot => {
    const errors: string[] = [];
    let mainnet: RoundData | null = null;
    const mi = mainKeys.indexOf(key);
    if (mi >= 0) {
      if (mainRes.status === 'fulfilled') {
        const r = mainRes.value[mi]!;
        if (r instanceof Error) errors.push(`mainnet: ${r.message}`);
        else mainnet = r;
      } else errors.push(`mainnet: ${errorMessage(mainRes.reason)}`);
    }

    let testnet: RoundData | null = null;
    const ti = testKeys.indexOf(key);
    if (ti >= 0) {
      if (testRes.status === 'fulfilled') {
        const r = testRes.value[ti]!;
        if (r instanceof Error) errors.push(`testnet: ${r.message}`);
        else testnet = r;
      } else errors.push(`testnet: ${errorMessage(testRes.reason)}`);
    }

    return {
      key,
      mainnetAddress: MAINNET_FEEDS[key] ?? null,
      testnetAddress: testAddrs[key],
      mainnet,
      testnet,
      ...(errors.length && { error: errors.join('; ') }),
    };
  });

  return {
    feeds,
    testnetBlockTimestamp: blockRes.status === 'fulfilled' && blockRes.value ? blockRes.value.timestamp : null,
  };
}

async function readRounds(client: PublicClient, addresses: Address[]): Promise<(RoundData | Error)[]> {
  const results = await client.multicall({
    allowFailure: true,
    contracts: addresses.flatMap((address) => [
      { address, abi: FEED_ABI, functionName: 'latestRoundData' } as const,
      { address, abi: FEED_ABI, functionName: 'decimals' } as const,
    ]),
  });
  return addresses.map((_, i) => {
    const round = results[2 * i]!;
    const decimals = results[2 * i + 1]!;
    if (round.status === 'failure') return new Error(shortError(round.error));
    if (decimals.status === 'failure') return new Error(shortError(decimals.error));
    const [, answer, , updatedAt] = round.result as readonly [bigint, bigint, bigint, bigint, bigint];
    return { answer, updatedAt, decimals: Number(decimals.result) };
  });
}

export function toReading(address: Address, r: RoundData): FeedReading {
  return {
    address,
    answer: r.answer.toString(),
    price: Number(r.answer) / 10 ** r.decimals,
    decimals: r.decimals,
    updatedAt: Number(r.updatedAt),
  };
}

/** viem errors carry multi-line details; keep the headline. */
export function shortError(err: unknown): string {
  const e = err as { shortMessage?: string; message?: string } | undefined;
  return (e?.shortMessage ?? e?.message ?? String(err)).split('\n')[0]!.slice(0, 200);
}
