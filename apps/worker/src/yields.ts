// Native yields of Skate's yield-bearing collateral, for the app's Earn view, both read on Robinhood Chain mainnet:
//  - spUSDG: Spark's savings rate (the vault's vsr, per second), which the keeper copies onto the testnet's mock vault.
//  - syrupUSDG (retired from Earn, still shown on open loops): the trailing 30-day growth of Chainlink's syrupUSDG /
//    USDG exchange rate, the feed the keeper copies.
// If a read fails, the keeper's fallback rate (SPUSDG_APY, SYRUP_APY) stands in.
import { createPublicClient, parseAbi, type PublicClient } from 'viem';
import { robinhood } from 'viem/chains';
import { cached, type WaitUntil } from './cache';
import type { Env } from './env';
import { publicTransport } from './http';
import { shortError } from './keeper/chain';
import { DEFAULT_MAINNET_RPC, MAINNET_FEEDS, MAINNET_VAULTS, spusdgApy, syrupApy } from './keeper/config';
import type { AssetYield, YieldsResponse } from './types';

/** The feed publishes about once a day, so its trailing 30-day rate barely moves within an hour; Spark's rate changes
 * only by governance. */
export const YIELDS_TTL_S = 3600;
/** After a failed read, the fallback rate stands this long before mainnet is asked again. */
export const YIELDS_FAIL_S = 60;

const DAY_S = 86_400;
/** Rounds to look back: the feed publishes daily, so 30 rounds is about 30 days. */
const WINDOW_ROUNDS = 30n;
/** A shorter span (e.g. just after a feed upgrade starts a new phase) is too noisy to annualize. */
const MIN_SPAN_DAYS = 7;
/**
 * A read at or past 100% a year (or one that overflows) is no savings rate: it is treated as a failed read, so the
 * fallback rate stands for YIELDS_FAIL_S rather than the figure for YIELDS_TTL_S. The app swaps one past it for its
 * fallback too (apps/web/src/lib/yields.ts).
 */
const MAX_APY = 1;

const RATE_FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);

export interface RatePoint {
  answer: bigint;
  /** Unix seconds. */
  updatedAt: bigint;
}

/**
 * Compounded APY between two exchange-rate rounds: (now / then)^(365 days / span) − 1. Null when the span is under
 * `minSpanDays` or an answer isn't positive.
 */
export function growthApy(now: RatePoint, then: RatePoint, minSpanDays = MIN_SPAN_DAYS): number | null {
  const span = Number(now.updatedAt - then.updatedAt);
  if (now.answer <= 0n || then.answer <= 0n || span < minSpanDays * DAY_S) return null;
  const ratio = Number((now.answer * 10n ** 18n) / then.answer) / 1e18;
  return Math.expm1((Math.log(ratio) * 365 * DAY_S) / span);
}

/**
 * Chainlink proxy round ids are (phase << 64) | round. The round `back` rounds before `latest` in the same phase, or
 * the phase's first round.
 */
export function earlierRoundId(latest: bigint, back: bigint): bigint {
  const phase = latest >> 64n;
  const round = latest & ((1n << 64n) - 1n);
  return (phase << 64n) | (round > back ? round - back : 1n);
}

const SPARK_VAULT_ABI = parseAbi(['function vsr() view returns (uint256)']);
const RAY = 10n ** 27n;
const YEAR_S = 365 * DAY_S;

/** Compounded APY of a per-second rate in ray (1e27 = 0%): Spark's vault savings rate. Null below 1e27. */
export function rayRateApy(perSecondRay: bigint): number | null {
  if (perSecondRay < RAY) return null;
  return Math.expm1(Math.log1p(Number(perSecondRay - RAY) / 1e27) * YEAR_S);
}

/** Mainnet reads for a public route: no retries (see publicTransport). */
function mainnetReader(env: Env): PublicClient {
  return createPublicClient({ chain: robinhood, transport: publicTransport(env.MAINNET_RPC_URL || DEFAULT_MAINNET_RPC) }) as PublicClient;
}

async function readSparkRate(env: Env): Promise<{ apy: number; asOf: number }> {
  const client = mainnetReader(env);
  const [vsr, block] = await Promise.all([
    client.readContract({ address: MAINNET_VAULTS.spUSDG!, abi: SPARK_VAULT_ABI, functionName: 'vsr' }),
    client.getBlock({ blockTag: 'latest' }),
  ]);
  const apy = rayRateApy(vsr);
  if (apy === null) throw new Error(`vsr ${vsr} is below 1e27`);
  if (!(apy < MAX_APY)) throw new Error(`vsr ${vsr} is ${apy} a year`);
  return { apy, asOf: Number(block.timestamp) };
}

async function readSyrupGrowth(env: Env): Promise<{ apy: number; asOf: number }> {
  const client = mainnetReader(env);
  const address = MAINNET_FEEDS.SYRUPUSDG!;
  const [roundId, answer, , updatedAt] = await client.readContract({ address, abi: RATE_FEED_ABI, functionName: 'latestRoundData' });
  const [, thenAnswer, , thenUpdatedAt] = await client.readContract({
    address,
    abi: RATE_FEED_ABI,
    functionName: 'getRoundData',
    args: [earlierRoundId(roundId, WINDOW_ROUNDS)],
  });
  const apy = growthApy({ answer, updatedAt }, { answer: thenAnswer, updatedAt: thenUpdatedAt });
  if (apy === null) throw new Error('not enough exchange-rate history for a 30-day rate');
  if (!(apy < MAX_APY)) throw new Error(`exchange-rate growth is ${apy} a year`);
  return { apy, asOf: Number(updatedAt) };
}

/** GET /v1/yields. Never throws: a failed read falls back to SPUSDG_APY / SYRUP_APY for YIELDS_FAIL_S. */
export async function getYields(env: Env, ctx?: WaitUntil): Promise<YieldsResponse> {
  const [spUSDG, syrupUSDG] = await Promise.all([spusdgYield(env, ctx), syrupYield(env, ctx)]);
  return { updatedAt: Date.now(), assets: { spUSDG, syrupUSDG } };
}

async function spusdgYield(env: Env, ctx?: WaitUntil): Promise<AssetYield> {
  try {
    const r = await cached('yields:spUSDG:v1', YIELDS_TTL_S, () => readSparkRate(env), { ctx, failSeconds: YIELDS_FAIL_S });
    return { apy: r.apy, source: 'mainnet-vault-rate', asOf: r.asOf };
  } catch (err) {
    console.warn('[yields] spUSDG: using SPUSDG_APY:', shortError(err));
    return { apy: spusdgApy(env), source: 'fallback', asOf: Math.floor(Date.now() / 1000) };
  }
}

async function syrupYield(env: Env, ctx?: WaitUntil): Promise<AssetYield> {
  try {
    const g = await cached('yields:syrupUSDG:v1', YIELDS_TTL_S, () => readSyrupGrowth(env), { ctx, failSeconds: YIELDS_FAIL_S });
    return { apy: g.apy, source: 'mainnet-feed-30d', asOf: g.asOf };
  } catch (err) {
    console.warn('[yields] syrupUSDG: using SYRUP_APY:', shortError(err));
    return { apy: syrupApy(env), source: 'fallback', asOf: Math.floor(Date.now() / 1000) };
  }
}
