import { accountFactoryAbi, deployments } from '@skate/sdk';
import { createPublicClient, type PublicClient } from 'viem';
import { robinhood, robinhoodTestnet } from 'viem/chains';
import { cached, type WaitUntil } from '../cache';
import { gateFromState, SEQUENCER_KEY, type SequencerState } from '../chunks/sequencer';
import type { Env } from '../env';
import { publicTransport } from '../http';
import { keeperStore } from '../state';
import { SUMMARY_KEY } from '../trims/run';
import type { KeeperFeedStatus, KeeperStatusResponse, SequencerStatus, SessionStatus, TrimsRunSummary } from '../types';
import { DEFAULT_MAINNET_RPC, DEFAULT_TESTNET_RPC } from './config';
import { readFeeds, toReading } from './chain';
import { feedMarketOpen, STALE_AFTER_S } from './config';
import { isStale } from './decide';
import { rateStatus } from '../rates/status';
import { getLastRun } from './run';
import { getLastMirrorRun } from '../mirror/run';
import { chainStore, KEEPER_CHAINS } from './chains';

/** Short cache: both RPCs are public and rate-limited. A failed read is remembered as long. */
const STATUS_TTL_S = 15;
/** Past its TTL, a status is still served this long while a fresh one loads. */
const STATUS_STALE_S = 60;

export async function keeperStatus(env: Env, ctx?: WaitUntil): Promise<KeeperStatusResponse> {
  const store = keeperStore(env);
  const [feeds, lastRun, rates, trims, sequencer, session, mirror, others] = await Promise.all([
    cached('keeper:status:v1', STATUS_TTL_S, () => readStatus(env), { ctx, failSeconds: STATUS_TTL_S, staleSeconds: STATUS_STALE_S }),
    getLastRun(),
    rateStatus(env, ctx),
    store.get<TrimsRunSummary>(SUMMARY_KEY).catch(() => null),
    store.get<SequencerState>(SEQUENCER_KEY).catch(() => null),
    sessionStatus(env, ctx),
    getLastMirrorRun().catch(() => null),
    // The other chains' trims and chunk gate, under their own keys.
    Promise.all(
      KEEPER_CHAINS.filter((c) => c.kvPrefix).map(async (c) => {
        const s = chainStore(store, c);
        const [t, q] = await Promise.all([
          s.get<TrimsRunSummary>(SUMMARY_KEY).catch(() => null),
          s.get<SequencerState>(SEQUENCER_KEY).catch(() => null),
        ]);
        return [String(c.id), { trims: t, sequencer: sequencerStatus(q ?? {}) }] as const;
      }),
    ),
  ]);
  const nowMs = Date.now();
  return {
    updatedAt: nowMs,
    lastRun,
    feeds: agedFeeds(feeds, nowMs),
    rates,
    trims,
    sequencer: sequencerStatus(sequencer ?? {}),
    session,
    mirror,
    chains: Object.fromEntries(others),
  };
}

/**
 * Feed statuses read up to STATUS_TTL_S + STATUS_STALE_S ago (cached), with their ages brought to `nowMs`, the
 * response's updatedAt: a cached read's ages were as of when it was read (2026-10-29 D-21).
 */
export function agedFeeds(feeds: readonly KeeperFeedStatus[], nowMs: number): KeeperFeedStatus[] {
  return feeds.map((f) => {
    const since = f.readAt === undefined ? 0 : Math.max(0, Math.floor((nowMs - f.readAt) / 1000));
    return {
      ...f,
      mainnetAgeSeconds: f.mainnetAgeSeconds === null ? null : f.mainnetAgeSeconds + since,
      testnetAgeSeconds: f.testnetAgeSeconds === null ? null : f.testnetAgeSeconds + since,
    };
  });
}

/** The chunk keeper's gate as it stands now, from what it last recorded. */
function sequencerStatus(state: SequencerState): SequencerStatus {
  const gate = gateFromState(state, Date.now());
  return {
    fill: gate.fill,
    down: gate.down,
    ...(gate.reason && { reason: gate.reason }),
    ...(state.downSince !== undefined && { downSince: state.downSince }),
    ...(state.resumedAt !== undefined && { resumedAt: state.resumedAt }),
    ...(state.seen && { seenAt: state.seen.at }),
  };
}

/** The current factory's sessionClosed(), on v9 and later; null on a factory without a session. */
async function sessionStatus(env: Env, ctx?: WaitUntil): Promise<SessionStatus | null> {
  const a = deployments[robinhoodTestnet.id]?.accounts;
  if (!a || a.version < 9) return null;
  const client = createPublicClient({ chain: robinhoodTestnet, transport: publicTransport(env.TESTNET_RPC_URL || DEFAULT_TESTNET_RPC) });
  const closed = await cached(
    'keeper:session:v1',
    STATUS_TTL_S,
    () => client.readContract({ address: a.factory, abi: accountFactoryAbi, functionName: 'sessionClosed' }),
    { ctx, failSeconds: STATUS_TTL_S },
  ).catch(() => null);
  return { closed };
}

/** Reads for a request: each RPC entry once, no retries, entries that just failed asked last (http.ts publicTransport). */
async function readStatus(env: Env): Promise<KeeperFeedStatus[]> {
  const testnet = createPublicClient({ chain: robinhoodTestnet, transport: publicTransport(env.TESTNET_RPC_URL || DEFAULT_TESTNET_RPC) }) as PublicClient;
  const mainnet = createPublicClient({ chain: robinhood, transport: publicTransport(env.MAINNET_RPC_URL || DEFAULT_MAINNET_RPC) }) as PublicClient;
  const { feeds, testnetBlockTimestamp } = await readFeeds(env, { testnet, mainnet });
  const nowMs = Date.now();
  const nowS = Math.floor(nowMs / 1000);
  // Testnet staleness is judged as the SDK and the account factory judge it: against block.timestamp, not wall time.
  const testnetNowS = testnetBlockTimestamp !== null ? Number(testnetBlockTimestamp) : nowS;
  return feeds.map((f) => ({
    feed: f.key,
    mainnet: f.mainnet && f.mainnetAddress ? toReading(f.mainnetAddress, f.mainnet) : null,
    testnet: f.testnet && f.testnetAddress ? toReading(f.testnetAddress, f.testnet) : null,
    marketOpen: feedMarketOpen(f.key, nowMs),
    mainnetAgeSeconds: f.mainnet ? nowS - Number(f.mainnet.updatedAt) : null,
    testnetAgeSeconds: f.testnet ? testnetNowS - Number(f.testnet.updatedAt) : null,
    testnetStale: f.testnet ? isStale(f.testnet.updatedAt, testnetNowS, STALE_AFTER_S) : null,
    // The same answer at another scale is another price (2026-10-29 D-21).
    inSync: !!(f.mainnet && f.testnet && f.mainnet.answer === f.testnet.answer && f.mainnet.decimals === f.testnet.decimals),
    readAt: nowMs,
    ...(f.error && { error: f.error }),
  }));
}
