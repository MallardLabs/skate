// The mirror router's quotes (contracts/src/mocks/SkateMirrorRouter.sol): the keeper asks Base mainnet's aggregator
// (Velora, whose public API serves integrators like a keeper; KyberSwap's refuses Workers) what a buy and a sale of a
// market's token would fill at, at two sizes, and copies the fit onto the router: the mid (mainnet's market price, which
// keeps moving while a stock feed is frozen), each side's spread at zero size and its cost per dollar of size. Testnet
// trades then cost what they would on mainnet.
import { marketKey, mirrorRouterAbi, ORACLE_PRICE_SCALE, oracleAbi, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import { createPublicClient, encodeFunctionData, erc20Abi, type Address, type PublicClient } from 'viem';
import { base } from 'viem/chains';
import type { Env } from '../env';
import { agreedValue, keeperTransport, rpcList, shortError } from '../keeper/chain';
import { BASE_SEPOLIA, chainSigningSender } from '../keeper/chains';
import { DEFAULT_BASE_RPC } from '../keeper/config';
import { keeperAccount, normalizePrivateKey } from '../keeper/run';
import { receiptWait } from '../keeper/send';
import type { MirrorAction } from '../types';

/** USDC on Base mainnet, the loan token the mirror's markets copy. */
export const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const VELORA = 'https://api.paraswap.io/prices';
const WAD = 10n ** 18n;
/** The trade sizes the fit is taken at, in whole dollars: the small one, then the larger ones tried in turn. */
export const SMALL_USD = 10_000n;
export const LARGE_USD = [100_000n, 30_000n] as const;
/**
 * Each market's quote is copied once it's this old, one market a run (four Velora calls, a second apart): within
 * Velora's public limits (1 a second, 5,000 a day) and well inside the router's hour.
 */
export const QUOTE_EVERY_S = 600n;
const CALL_GAP_MS = 1_100;
/** A mid this far from the testnet oracle is a bad read, not a market: the old quote stays. */
const MAX_MID_GAP_BPS = 2_500n;
/** The router's cap on a spread at zero size (MAX_SPREAD). */
const MAX_SPREAD = WAD / 10n;
const RECEIPT_TIMEOUT_MS = 20_000;

/**
 * One market's mainnet fills: what a small and a larger buy return, and a sale of each size's worth. A larger fill is null
 * where mainnet had no route that big (AAPLc's buy side is thin past $30k).
 */
export interface Fills {
  /** Loan-token units in, collateral units out. */
  buySmall: { in: bigint; out: bigint };
  buyLarge: { in: bigint; out: bigint } | null;
  /** Collateral units in, loan-token units out. */
  sellSmall: { in: bigint; out: bigint };
  sellLarge: { in: bigint; out: bigint } | null;
}

/** SkateMirrorRouter.Quote, without updatedAt. */
export interface RouterQuote {
  mid: bigint;
  buySpread: bigint;
  sellSpread: bigint;
  buySlope: bigint;
  sellSlope: bigint;
}

const sqrt = (n: bigint): bigint => {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (let i = 0; i < 6; i++) x = (x + n / x) >> 1n;
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return x;
};

/**
 * The router quote that reproduces mainnet's fills: the mid is the geometric mean of the small buy's and the small
 * sale's prices (loan units per collateral unit, scaled 1e36), each side's cost is its shortfall against the mid, and
 * the two sizes fix that side's spread at zero size and its slope per whole loan token (`loanUnit` units). A cost that
 * falls with size fits as a flat spread. A side with no larger fill keeps `fallback`'s slope (the quote in force) and
 * takes its spread from the small fill. Null when a fill is empty.
 */
export function fitQuote(f: Fills, loanUnit: bigint, fallback?: Pick<RouterQuote, 'buySlope' | 'sellSlope'>): RouterQuote | null {
  const fills = [f.buySmall, f.buyLarge, f.sellSmall, f.sellLarge].filter((x): x is { in: bigint; out: bigint } => x !== null);
  if (fills.some((x) => x.in <= 0n || x.out <= 0n)) return null;
  if ((!f.buyLarge || !f.sellLarge) && !fallback) return null;
  const buyPrice = (x: { in: bigint; out: bigint }) => (x.in * ORACLE_PRICE_SCALE) / x.out;
  const sellPrice = (x: { in: bigint; out: bigint }) => (x.out * ORACLE_PRICE_SCALE) / x.in;
  const mid = sqrt(buyPrice(f.buySmall) * sellPrice(f.sellSmall));
  if (mid === 0n) return null;
  // A buy pays the mid over (1 - cost); a sale gets the mid times (1 - cost).
  const buyCost = (x: { in: bigint; out: bigint }) => {
    const p = buyPrice(x);
    return p > mid ? ((p - mid) * WAD) / p : 0n;
  };
  const sellCost = (x: { in: bigint; out: bigint }) => {
    const p = sellPrice(x);
    return p < mid ? ((mid - p) * WAD) / mid : 0n;
  };
  const side = (small: bigint, large: bigint | null, smallUsd: bigint, largeUsd: bigint, kept: bigint) => {
    const slope = large === null ? kept : large > small ? (large - small) / (largeUsd - smallUsd) : 0n;
    const fromSlope = slope * smallUsd;
    const spread = small > fromSlope ? small - fromSlope : 0n;
    return { spread: spread > MAX_SPREAD ? MAX_SPREAD : spread, slope };
  };
  // Each side's sizes in whole loan tokens: what the buys put in, what the sales are worth at the mid.
  const usd = (loan: bigint) => loan / loanUnit;
  const sellUsd = (x: { in: bigint }) => usd((x.in * mid) / ORACLE_PRICE_SCALE);
  if (f.buyLarge && usd(f.buyLarge.in) <= usd(f.buySmall.in)) return null;
  if (f.sellLarge && sellUsd(f.sellLarge) <= sellUsd(f.sellSmall)) return null;
  const buy = side(buyCost(f.buySmall), f.buyLarge && buyCost(f.buyLarge), usd(f.buySmall.in), f.buyLarge ? usd(f.buyLarge.in) : 0n, fallback?.buySlope ?? 0n);
  const sell = side(sellCost(f.sellSmall), f.sellLarge && sellCost(f.sellLarge), sellUsd(f.sellSmall), f.sellLarge ? sellUsd(f.sellLarge) : 0n, fallback?.sellSlope ?? 0n);
  return { mid, buySpread: buy.spread, sellSpread: sell.spread, buySlope: buy.slope, sellSlope: sell.slope };
}

/** Velora's output for `amountIn` of `tokenIn` on Base mainnet, or null without a route. */
export async function veloraOut(
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  decimalsIn: number,
  decimalsOut: number,
  fetchFn: typeof fetch = fetch,
): Promise<bigint | null> {
  const q = new URLSearchParams({
    srcToken: tokenIn,
    destToken: tokenOut,
    amount: amountIn.toString(),
    srcDecimals: String(decimalsIn),
    destDecimals: String(decimalsOut),
    side: 'SELL',
    network: '8453',
    partner: 'skate9',
  });
  const res = await fetchFn(`${VELORA}?${q}`, { signal: AbortSignal.timeout(8_000) });
  // No route is an answer; anything else (a refusal, a rate limit) is an error the run reports.
  if (res.status === 400 || res.status === 404) return null;
  if (!res.ok) throw new Error(`Velora HTTP ${res.status}`);
  const body = (await res.json()) as { priceRoute?: { destAmount?: string } };
  const out = body.priceRoute?.destAmount;
  return out ? BigInt(out) : null;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Why `m`'s mainnet fills can't be sized in its testnet tokens' units, or null. marketFills asks Velora in mainnet's
 * token units, sized with the testnet's decimals (the router's mid is in testnet units), so both of the market's tokens
 * must have mainnet's decimals: the testnet tokens' own decimals(), read on `testnet` (2026-10-29 final D-07), which the
 * deployment's record, what the sizing uses, must match too. Mainnet's are read where its RPCs agree (keeper/chain.ts
 * agreedValue), as the mirror's copies are.
 */
async function decimalsMismatch(testnet: Pick<PublicClient, 'readContract'>, urls: readonly string[], m: SkateMarket): Promise<string | null> {
  const clients = urls.map((url) => createPublicClient({ chain: base, transport: keeperTransport([url]) }));
  const pairs = [
    [m.mirror!.token, m.collateral],
    [BASE_USDC, m.loan],
  ] as const;
  for (const [token, own] of pairs) {
    let decimals: number;
    try {
      decimals = await testnet.readContract({ address: own.address, abi: erc20Abi, functionName: 'decimals' });
    } catch (err) {
      return `testnet decimals: ${shortError(err)}`;
    }
    const per = await Promise.allSettled(clients.map((c) => c.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' })));
    const mainnet = agreedValue(per.map((p) => (p.status === 'fulfilled' ? p.value : undefined)));
    if (mainnet instanceof Error) return `mainnet decimals: ${mainnet.message}`;
    if (mainnet !== decimals) return `decimals mismatch (mainnet ${mainnet}, testnet ${decimals})`;
    if (own.decimals !== decimals) return `decimals mismatch (testnet ${decimals}, deployment ${own.decimals})`;
  }
  return null;
}

/**
 * One market's mainnet fills, sized at the testnet oracle price, a call at a time: a small buy and sale (null without a
 * route) and, for each side, the largest of LARGE_USD mainnet can fill (null when none can).
 */
async function marketFills(m: SkateMarket, oraclePrice: bigint, fetchFn: typeof fetch): Promise<Fills | null> {
  const unit = 10n ** BigInt(m.loan.decimals);
  const token = m.mirror!.token;
  const c = m.collateral.decimals;
  const l = m.loan.decimals;
  let calls = 0;
  const fill = async (buying: boolean, dollars: bigint) => {
    if (calls++ > 0) await pause(CALL_GAP_MS);
    const amountIn = buying ? dollars * unit : (dollars * unit * ORACLE_PRICE_SCALE) / oraclePrice;
    const out = await (buying ? veloraOut(BASE_USDC, token, amountIn, l, c, fetchFn) : veloraOut(token, BASE_USDC, amountIn, c, l, fetchFn));
    return out === null ? null : { in: amountIn, out };
  };
  const larger = async (buying: boolean) => {
    for (const dollars of LARGE_USD) {
      const f = await fill(buying, dollars);
      if (f) return f;
    }
    return null;
  };
  const buySmall = await fill(true, SMALL_USD);
  const sellSmall = buySmall && (await fill(false, SMALL_USD));
  if (!buySmall || !sellSmall) return null;
  return { buySmall, buyLarge: await larger(true), sellSmall, sellLarge: await larger(false) };
}

/**
 * Copy mainnet's aggregator prices onto the mirror router for one market a run, once its quote is QUOTE_EVERY_S old. A
 * market mainnet can't quote (no route, or a mid far from the oracle) gets the oracle price with the spreads it had, so
 * it stays tradable instead of going stale.
 */
export async function runMirrorQuotes(
  env: Env,
  d: SkateDeployment,
  opts: { deadline?: number; fetchFn?: typeof fetch } = {},
): Promise<MirrorAction[]> {
  const router = d.mirrorRouter;
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!router || !pk) return [];
  const { client, send } = chainSigningSender(env, keeperAccount(pk), BASE_SEPOLIA);
  // The router quotes per token: markets on one collateral share its quote, set once.
  const ms = d.markets
    .filter((m) => m.mirror && !m.vault)
    .filter((m, i, all) => all.findIndex((x) => x.collateral.address.toLowerCase() === m.collateral.address.toLowerCase()) === i);
  if (!ms.length) return [];
  const [block, current] = await Promise.all([
    client.getBlock(),
    Promise.all(ms.map((m) => client.readContract({ address: router, abi: mirrorRouterAbi, functionName: 'quoteOf', args: [m.collateral.address] }))),
  ]);
  // The due markets take turns, a minute each: one mainnet can't quote doesn't hold up the rest.
  const due = ms.map((_, i) => i).filter((i) => block.timestamp - BigInt(current[i]!.updatedAt) >= QUOTE_EVERY_S);
  if (!due.length) return [];
  const k = due[Math.floor(Date.now() / 60_000) % due.length]!;
  const m = ms[k]!;

  const actions: MirrorAction[] = [];
  const done = () => {
    console.log(`[quotes ${d.chainId}] ${actions.map((a) => `${a.market} ${a.action}${a.detail ? ` (${a.detail})` : ''}${a.error ? ` FAILED (${a.error})` : ''}`).join(' | ')}`);
    return actions;
  };
  try {
    const price = await client.readContract({ address: m.params.oracle, abi: oracleAbi, functionName: 'price' });
    // An aggregator that refuses (Velora answers Workers with 403 now and then) is no worse than no route; nor is a
    // token whose decimals the fills couldn't be sized in.
    let refused = (await decimalsMismatch(client, rpcList(env.BASE_RPC_URL || DEFAULT_BASE_RPC, DEFAULT_BASE_RPC), m)) ?? undefined;
    const fills = refused
      ? null
      : await marketFills(m, price, opts.fetchFn ?? fetch).catch((err) => {
          refused = shortError(err);
          return null;
        });
    let q = fills && fitQuote(fills, 10n ** BigInt(m.loan.decimals), current[k]);
    const gap = q ? (q.mid > price ? q.mid - price : price - q.mid) : 0n;
    let note: string | undefined;
    if (!q || gap * 10_000n > price * MAX_MID_GAP_BPS) {
      // No usable mainnet quote (no route, a refusal, or a mid far from the oracle): the market stays tradable at the
      // oracle price with the spreads and slopes it had, rather than going stale.
      note = q ? 'mainnet mid over 25% from the oracle: oracle price' : `${refused ?? 'no mainnet route'}: oracle price`;
      const c = current[k]!;
      q = { mid: price, buySpread: c.buySpread, sellSpread: c.sellSpread, buySlope: c.buySlope, sellSlope: c.sellSlope };
    }
    if (Date.now() > (opts.deadline ?? Infinity)) {
      actions.push({ market: marketKey(m), action: 'quote', error: 'out of time' });
      return done();
    }
    const data = encodeFunctionData({ abi: mirrorRouterAbi, functionName: 'setQuotes', args: [[m.collateral.address], [{ ...q, updatedAt: 0 }]] });
    const hash = await send(router, data, 'quotes');
    const r = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
    actions.push(
      r.status === 'success'
        ? { market: marketKey(m), action: 'quote', txHash: hash, ...(note && { detail: note }) }
        : { market: marketKey(m), action: 'quote', error: `tx ${hash} reverted` },
    );
  } catch (err) {
    actions.push({ market: marketKey(m), action: 'quote', error: shortError(err) });
  }
  return done();
}
