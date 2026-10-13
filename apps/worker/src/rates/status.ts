import { privateKeyToAccount } from 'viem/accounts';
import { cached, type WaitUntil } from '../cache';
import type { Env } from '../env';
import { errorMessage } from '../http';
import { testnetClient } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';
import type { RateKeeperStatus, RateMarketStatus } from '../types';
import { ratesDeployment, readRates, type RateMarketState } from './chain';
import { rampUtilization, rateTargets, type RateTargets } from './config';
import { rateToApy } from './decide';
import { getLastRatesRun } from './run';

const STATUS_TTL_S = 15;

/** Each market's rate against its target and what the next run would do (a dry run), plus the last run. */
export async function rateStatus(env: Env, ctx?: WaitUntil): Promise<RateKeeperStatus> {
  const lastRun = await getLastRatesRun();
  let targets: RateTargets | null;
  try {
    targets = rateTargets(env);
  } catch (err) {
    return { markets: [], lastRun, error: errorMessage(err) };
  }
  const d = ratesDeployment();
  if (!d) return { markets: [], lastRun, error: 'no testnet deployment in @skate/sdk yet' };
  const pk = normalizePrivateKey(env.KEEPER_PK);
  const keeper = pk ? privateKeyToAccount(pk).address : null;

  try {
    const markets = await cached(
      'rates:status:v1',
      STATUS_TTL_S,
      async () => (await readRates(testnetClient(env), d, targets ?? {}, keeper, rampUtilization(env))).markets.map(toStatus),
      { ctx },
    );
    const error = !targets ? 'RATE_TARGETS not set; rate keeper off' : !keeper ? 'KEEPER_PK not set' : undefined;
    return { markets, lastRun, ...(error && { error }) };
  } catch (err) {
    return { markets: [], lastRun, error: errorMessage(err) };
  }
}

function toStatus(s: RateMarketState): RateMarketStatus {
  const d = s.decision;
  return {
    market: s.market.symbol,
    borrowApy: s.borrowApy,
    targetApy: s.targetApy,
    rateAtTargetApy: rateToApy(s.rateAtTarget),
    utilization: s.utilization,
    targetUtilization: d?.targetUtilization ?? null,
    keeperDebt: Number(s.keeperDebt) / 1e6,
    action: d?.action ?? 'hold',
    amount: Number(d?.amount ?? 0n) / 1e6,
    reason: d?.reason ?? 'no target',
  };
}
