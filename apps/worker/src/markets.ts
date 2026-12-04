// Each testnet market's borrow rate and fees, for the app's Trade headline. Read with the SDK's own readMarketSnapshot,
// so the numbers are exactly what the browser would compute; the worker just serves them from its edge cache, saving a
// first-time visitor the chained testnet RPC calls.
import { getDeployment, marketKey, readMarketSnapshot } from '@skate/sdk';
import { createPublicClient, type PublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import { cached, type WaitUntil } from './cache';
import type { Env } from './env';
import { publicTransport } from './http';
import { shortError } from './keeper/chain';
import { DEFAULT_TESTNET_RPC } from './keeper/config';
import { IRM } from './rates/decide';
import { keeperStore } from './state';
import type { MarketRates, MarketRatesResponse } from './types';

const CHAIN_ID = robinhoodTestnet.id;

/** Borrow rates move with every borrow and repay; the app only uses these until its own snapshot reads land. */
export const MARKETS_TTL_S = 15;
/** How long past the TTL the last rates may still be served while they refresh. */
export const MARKETS_STALE_S = 45;
/** When no market could be read, page views answer from that failure this long instead of reading again. */
export const MARKETS_FAIL_S = 15;

/**
 * The last rates read are kept (KV, when bound) this long as a fallback. From some Cloudflare locations the public RPCs
 * refuse the read outright (429, seen 2026-12-04 after the read was already down to two markets at a time), and a
 * location's edge cache starts empty. Borrow rates drift slowly and the app only uses these until its own reads land,
 * so rates a few minutes old beat none.
 */
export const MARKETS_LAST_GOOD_S = 10 * 60;
/** The fallback is written at most this often per isolate. */
const SAVE_EVERY_MS = 60_000;
const LAST_KEY = `markets:last:v1:${CHAIN_ID}`;
let savedAt = 0;

/** How many markets are read at once (see readMarketRates). */
const READS_AT_ONCE = 2;

/**
 * The most the testnet contracts can answer: AdaptiveCurveIrm's highest borrow rate (per second, 1e18), at its highest
 * rate at target and 100% utilization; and SkateAccountFactory's MAX_FEE_BPS. A market read past either is left out
 * rather than headlined: the public read trusts the configured RPCs, but not a figure no contract gives.
 */
const MAX_BORROW_RATE = BigInt(Math.ceil(IRM.maxRateAtTarget * IRM.curveSteepness * 1e18));
const MAX_FEE_BPS = 100;

/** GET /v1/markets. Throws only when no market could be read, and keeps that failure MARKETS_FAIL_S. */
export function getMarketRates(env: Env, ctx?: WaitUntil): Promise<MarketRatesResponse> {
  return cached(`markets:v1:${CHAIN_ID}`, MARKETS_TTL_S, () => readOrLastGood(env, ctx), {
    edge: true,
    ctx,
    staleSeconds: MARKETS_STALE_S,
    failSeconds: MARKETS_FAIL_S,
  });
}

/** A fresh read, kept as the fallback; when it fails, the last one kept, if recent enough. Without KV: the read alone. */
async function readOrLastGood(env: Env, ctx?: WaitUntil): Promise<MarketRatesResponse> {
  const store = keeperStore(env);
  try {
    const fresh = await readMarketRates(env);
    if (store.durable && Date.now() - savedAt > SAVE_EVERY_MS) {
      savedAt = Date.now();
      const save = store.put(LAST_KEY, fresh, MARKETS_LAST_GOOD_S).catch((e) => console.warn('[markets] fallback not saved:', shortError(e)));
      if (ctx) ctx.waitUntil(save);
      else await save;
    }
    return fresh;
  } catch (err) {
    const last = store.durable ? await store.get<MarketRatesResponse>(LAST_KEY).catch(() => null) : null;
    const usable = last && last.chainId === CHAIN_ID && Number.isFinite(last.updatedAt) && Date.now() - last.updatedAt < MARKETS_LAST_GOOD_S * 1000;
    if (!usable) throw err;
    console.warn('[markets] read failed, serving the last rates kept:', shortError(err));
    return last;
  }
}

async function readMarketRates(env: Env): Promise<MarketRatesResponse> {
  const d = getDeployment(CHAIN_ID);
  // One JSON-RPC batch per round of reads, not a subrequest per call, and no retries: a page view shouldn't multiply
  // requests to an RPC that is already failing.
  const client = createPublicClient({
    chain: robinhoodTestnet,
    transport: publicTransport(env.TESTNET_RPC_URL || DEFAULT_TESTNET_RPC, { batch: true }),
  }) as PublicClient;
  // Two markets at a time: the public RPC counts every call in a batch, and answers all seven markets at once with 429
  // (read on 2026-12-04, when it failed every read here). Slower, but the edge cache serves page views meanwhile.
  const results: PromiseSettledResult<Awaited<ReturnType<typeof readMarketSnapshot>>>[] = [];
  for (let i = 0; i < d.markets.length; i += READS_AT_ONCE) {
    results.push(...(await Promise.allSettled(d.markets.slice(i, i + READS_AT_ONCE).map((m) => readMarketSnapshot(client, d, m)))));
  }
  const markets: Record<string, MarketRates> = {};
  results.forEach((r, i) => {
    // By key: markets that share a collateral (NVDA, NVDA-galaxy, NVDA-thesis) each have their own rate.
    const key = marketKey(d.markets[i]!);
    if (r.status === 'rejected') {
      console.warn(`[markets] ${key}: read failed:`, shortError(r.reason));
      return;
    }
    const s = r.value;
    if (s.borrowRatePerSecond > MAX_BORROW_RATE || s.tradeFeeBps > MAX_FEE_BPS) {
      console.warn(`[markets] ${key}: left out:`, `implausible borrow rate ${s.borrowRatePerSecond} or fee ${s.tradeFeeBps} bps`);
      return;
    }
    markets[key] = {
      borrowRatePerSecond: s.borrowRatePerSecond.toString(),
      borrowApy: s.borrowApy,
      tradeFeeBps: s.tradeFeeBps,
      swapFeeBps: s.swapFeeBps,
    };
  });
  if (!Object.keys(markets).length) throw new Error(`no testnet market could be read (${d.markets.length} tried)`);
  return { chainId: CHAIN_ID, updatedAt: Date.now(), markets };
}
