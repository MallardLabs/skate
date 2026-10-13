// Native yields of Skate's yield-bearing collateral, for the app's Earn view. Today that is syrupUSDG: the trailing
// 30-day growth of Chainlink's syrupUSDG / USDG exchange rate on Robinhood Chain mainnet, the feed the keeper copies to
// the testnet market. If it can't be read, the keeper's fallback rate (SYRUP_APY) stands in.
import { parseAbi } from 'viem';
import { cached, type WaitUntil } from './cache';
import type { Env } from './env';
import { mainnetClient, shortError } from './keeper/chain';
import { MAINNET_FEEDS, syrupApy } from './keeper/config';
import type { AssetYield, YieldsResponse } from './types';

/** The feed publishes about once a day, so its trailing 30-day rate barely moves within an hour. */
export const YIELDS_TTL_S = 3600;

const DAY_S = 86_400;
/** Rounds to look back: the feed publishes daily, so 30 rounds is about 30 days. */
const WINDOW_ROUNDS = 30n;
/** A shorter span (e.g. just after a feed upgrade starts a new phase) is too noisy to annualize. */
const MIN_SPAN_DAYS = 7;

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

async function readSyrupGrowth(env: Env): Promise<{ apy: number; asOf: number }> {
  const client = mainnetClient(env);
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
  return { apy, asOf: Number(updatedAt) };
}

/** GET /v1/yields. Never throws: a failed read falls back to SYRUP_APY, and only successes are cached. */
export async function getYields(env: Env, ctx?: WaitUntil): Promise<YieldsResponse> {
  let syrupUSDG: AssetYield;
  try {
    const g = await cached('yields:syrupUSDG:v1', YIELDS_TTL_S, () => readSyrupGrowth(env), { ctx });
    syrupUSDG = { apy: g.apy, source: 'mainnet-feed-30d', asOf: g.asOf };
  } catch (err) {
    console.warn('[yields] syrupUSDG: using SYRUP_APY:', shortError(err));
    syrupUSDG = { apy: syrupApy(env), source: 'fallback', asOf: Math.floor(Date.now() / 1000) };
  }
  return { updatedAt: Date.now(), assets: { syrupUSDG } };
}
