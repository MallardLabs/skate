import { createPublicClient, type PublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import { cached, type WaitUntil } from '../cache';
import type { Env } from '../env';
import { errorMessage, publicTransport } from '../http';
import { DEFAULT_TESTNET_RPC } from '../keeper/config';
import { keeperAddress } from '../keeper/run';
import type { RateKeeperStatus, RateMarketStatus } from '../types';
import { ratesDeployment, readRates, type RateMarketState } from './chain';
import { rampUtilization, rateMirrors, rateTargets, type RateMirrors, type RateTargets } from './config';
import { rateToApy } from './decide';
import { getLastRatesRun } from './run';

/** A failed read is remembered as long. */
const STATUS_TTL_S = 15;
/** Past its TTL, a status is still served this long while a fresh one loads. */
const STATUS_STALE_S = 60;

/** Each market's rate against its target and what the next run would do (a dry run), plus the last run. */
export async function rateStatus(env: Env, ctx?: WaitUntil): Promise<RateKeeperStatus> {
  const lastRun = await getLastRatesRun();
  let targets: RateTargets | null;
  let mirrors: RateMirrors;
  try {
    targets = rateTargets(env);
    mirrors = rateMirrors(env);
  } catch (err) {
    return { markets: [], lastRun, error: errorMessage(err) };
  }
  const d = ratesDeployment();
  if (!d) return { markets: [], lastRun, error: 'no testnet deployment in @skate/sdk yet' };
  // Derived once per isolate, and null (never thrown) for a key that can't sign.
  const keeper = keeperAddress(env);

  try {
    // Each RPC entry once, no retries: a page view during an outage costs one attempt per entry.
    const client = createPublicClient({ chain: robinhoodTestnet, transport: publicTransport(env.TESTNET_RPC_URL || DEFAULT_TESTNET_RPC) }) as PublicClient;
    const markets = await cached(
      'rates:status:v2',
      STATUS_TTL_S,
      async () => (await readRates(client, d, targets ?? {}, keeper, rampUtilization(env), mirrors)).markets.map(toStatus),
      { ctx, failSeconds: STATUS_TTL_S, staleSeconds: STATUS_STALE_S },
    );
    const error = !targets ? 'RATE_TARGETS not set; rate keeper off' : !keeper ? 'KEEPER_PK not set or malformed' : undefined;
    return { markets, lastRun, ...(error && { error }) };
  } catch (err) {
    return { markets: [], lastRun, error: errorMessage(err) };
  }
}

function toStatus(s: RateMarketState): RateMarketStatus {
  const d = s.decision;
  return {
    market: s.key,
    ...(s.mirror && { mirror: s.mirror }),
    borrowApy: s.borrowApy,
    targetApy: s.targetApy,
    rateAtTargetApy: rateToApy(s.rateAtTarget),
    utilization: s.utilization,
    targetUtilization: d?.targetUtilization ?? null,
    keeperDebt: Number(s.keeperDebt) / 10 ** s.market.loan.decimals,
    action: d?.action ?? 'hold',
    amount: Number(d?.amount ?? 0n) / 10 ** s.market.loan.decimals,
    reason: d?.reason ?? (s.mirror ? 'copies mainnet' : 'no target'),
  };
}
