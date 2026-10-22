import { cached, type WaitUntil } from '../cache';
import type { Env } from '../env';
import { keeperStore } from '../state';
import { SUMMARY_KEY } from '../trims/run';
import type { KeeperFeedStatus, KeeperStatusResponse, TrimsRunSummary } from '../types';
import { readFeeds, toReading } from './chain';
import { feedMarketOpen, STALE_AFTER_S } from './config';
import { isStale } from './decide';
import { rateStatus } from '../rates/status';
import { getLastRun } from './run';

/** Short cache: both RPCs are public and rate-limited. */
const STATUS_TTL_S = 15;

export async function keeperStatus(env: Env, ctx?: WaitUntil): Promise<KeeperStatusResponse> {
  const [feeds, lastRun, rates, trims] = await Promise.all([
    cached('keeper:status:v1', STATUS_TTL_S, () => readStatus(env), { ctx }),
    getLastRun(),
    rateStatus(env, ctx),
    keeperStore(env)
      .get<TrimsRunSummary>(SUMMARY_KEY)
      .catch(() => null),
  ]);
  return { updatedAt: Date.now(), lastRun, feeds, rates, trims };
}

async function readStatus(env: Env): Promise<KeeperFeedStatus[]> {
  const { feeds, testnetBlockTimestamp } = await readFeeds(env);
  const nowMs = Date.now();
  const nowS = Math.floor(nowMs / 1000);
  // Testnet staleness is judged the way SkateOracleSwapper does: against block.timestamp, not wall time.
  const testnetNowS = testnetBlockTimestamp !== null ? Number(testnetBlockTimestamp) : nowS;
  return feeds.map((f) => ({
    feed: f.key,
    mainnet: f.mainnet && f.mainnetAddress ? toReading(f.mainnetAddress, f.mainnet) : null,
    testnet: f.testnet && f.testnetAddress ? toReading(f.testnetAddress, f.testnet) : null,
    marketOpen: feedMarketOpen(f.key, nowMs),
    mainnetAgeSeconds: f.mainnet ? nowS - Number(f.mainnet.updatedAt) : null,
    testnetAgeSeconds: f.testnet ? testnetNowS - Number(f.testnet.updatedAt) : null,
    testnetStale: f.testnet ? isStale(f.testnet.updatedAt, testnetNowS, STALE_AFTER_S) : null,
    inSync: !!(f.mainnet && f.testnet && f.mainnet.answer === f.testnet.answer),
    ...(f.error && { error: f.error }),
  }));
}
