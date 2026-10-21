// Each testnet market's borrow rate and fees, for the app's Trade headline. Read with the SDK's own readMarketSnapshot,
// so the numbers are exactly what the browser would compute; the worker just serves them from its edge cache, saving a
// first-time visitor the chained testnet RPC calls.
import { getDeployment, readMarketSnapshot } from '@skate/sdk';
import { robinhoodTestnet } from 'viem/chains';
import { cached, type WaitUntil } from './cache';
import type { Env } from './env';
import { shortError, testnetClient } from './keeper/chain';
import type { MarketRates, MarketRatesResponse } from './types';

const CHAIN_ID = robinhoodTestnet.id;

/** Borrow rates move with every borrow and repay; the app only uses these until its own snapshot reads land. */
export const MARKETS_TTL_S = 15;
/** How long past the TTL the last rates may still be served while they refresh. */
export const MARKETS_STALE_S = 45;

/** GET /v1/markets. Throws (and caches nothing) only when no market could be read. */
export function getMarketRates(env: Env, ctx?: WaitUntil): Promise<MarketRatesResponse> {
  return cached(`markets:v1:${CHAIN_ID}`, MARKETS_TTL_S, () => readMarketRates(env), {
    edge: true,
    ctx,
    staleSeconds: MARKETS_STALE_S,
  });
}

async function readMarketRates(env: Env): Promise<MarketRatesResponse> {
  const d = getDeployment(CHAIN_ID);
  // One JSON-RPC batch per round of reads, not a subrequest per call.
  const client = testnetClient(env, true);
  const results = await Promise.allSettled(d.markets.map((m) => readMarketSnapshot(client, d, m)));
  const markets: Record<string, MarketRates> = {};
  results.forEach((r, i) => {
    const symbol = d.markets[i]!.symbol;
    if (r.status === 'rejected') {
      console.warn(`[markets] ${symbol}: read failed:`, shortError(r.reason));
      return;
    }
    const s = r.value;
    markets[symbol] = {
      borrowRatePerSecond: s.borrowRatePerSecond.toString(),
      borrowApy: s.borrowApy,
      tradeFeeBps: s.tradeFeeBps,
      swapFeeBps: s.swapFeeBps,
    };
  });
  if (!Object.keys(markets).length) throw new Error(`no testnet market could be read (${d.markets.length} tried)`);
  return { chainId: CHAIN_ID, updatedAt: Date.now(), markets };
}
