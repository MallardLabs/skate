// The mirror router's quotes (contracts/src/mocks/SkateMirrorRouter.sol): the keeper asks Base mainnet's aggregator
// (Velora, whose public API serves integrators like a keeper; KyberSwap's refuses Workers) what a buy and a sale of a
// market's token would fill at, at two sizes, and copies the fit onto the router: the mid (mainnet's market price, which
// keeps moving while a stock feed is frozen), each side's spread at zero size and its cost per dollar of size. Testnet
// trades then cost what they would on mainnet.
import { mirrorRouterAbi, ORACLE_PRICE_SCALE, oracleAbi, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import { encodeFunctionData, type Address } from 'viem';
import type { Env } from '../env';
import { shortError } from '../keeper/chain';
import { BASE_SEPOLIA, chainSigningSender } from '../keeper/chains';
import { keeperAccount, normalizePrivateKey } from '../keeper/run';
import { receiptWait } from '../keeper/send';
import type { MirrorAction } from '../types';

/** USDC on Base mainnet, the loan token the mirror's markets copy. */
export const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const VELORA = 'https://api.paraswap.io/prices';
const WAD = 10n ** 18n;
/** The two trade sizes the fit is taken at, in whole dollars. */
export const SMALL_USD = 10_000n;
export const LARGE_USD = 100_000n;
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

/** One market's mainnet fills: what a buy of `small`/`large` dollars returns, and a sale of that many dollars' worth. */
export interface Fills {
  /** Loan-token units in, collateral units out. */
  buySmall: { in: bigint; out: bigint };
  buyLarge: { in: bigint; out: bigint };
  /** Collateral units in, loan-token units out. */
  sellSmall: { in: bigint; out: bigint };
  sellLarge: { in: bigint; out: bigint };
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
 * The router quote that reproduces mainnet's four fills: the mid is the geometric mean of the small buy's and the small
 * sale's prices (loan units per collateral unit, scaled 1e36), each side's cost is its shortfall against the mid, and
 * the two sizes fix that side's spread at zero size and its slope per whole loan token (`loanUnit` units). A cost that
 * falls with size fits as a flat spread. Null when a fill is empty.
 */
export function fitQuote(f: Fills, loanUnit: bigint): RouterQuote | null {
  if ([f.buySmall, f.buyLarge, f.sellSmall, f.sellLarge].some((x) => x.in <= 0n || x.out <= 0n)) return null;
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
  const side = (small: bigint, large: bigint, smallUsd: bigint, largeUsd: bigint) => {
    const slope = large > small ? (large - small) / (largeUsd - smallUsd) : 0n;
    const fromSlope = slope * smallUsd;
    const spread = small > fromSlope ? small - fromSlope : 0n;
    return { spread: spread > MAX_SPREAD ? MAX_SPREAD : spread, slope };
  };
  // Each side's sizes in whole loan tokens: what the buys put in, what the sales are worth at the mid.
  const usd = (loan: bigint) => loan / loanUnit;
  const sellUsd = (x: { in: bigint }) => usd((x.in * mid) / ORACLE_PRICE_SCALE);
  const buy = side(buyCost(f.buySmall), buyCost(f.buyLarge), usd(f.buySmall.in), usd(f.buyLarge.in));
  const sell = side(sellCost(f.sellSmall), sellCost(f.sellLarge), sellUsd(f.sellSmall), sellUsd(f.sellLarge));
  if (usd(f.buyLarge.in) <= usd(f.buySmall.in) || sellUsd(f.sellLarge) <= sellUsd(f.sellSmall)) return null;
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

/** One market's four mainnet fills, sized at the testnet oracle price, a call at a time; null if any has no route. */
async function marketFills(m: SkateMarket, oraclePrice: bigint, fetchFn: typeof fetch): Promise<Fills | null> {
  const unit = 10n ** BigInt(m.loan.decimals);
  const token = m.mirror!.token;
  const c = m.collateral.decimals;
  const l = m.loan.decimals;
  const legs: [Address, Address, bigint, number, number][] = [
    [BASE_USDC, token, SMALL_USD * unit, l, c],
    [BASE_USDC, token, LARGE_USD * unit, l, c],
    [token, BASE_USDC, (SMALL_USD * unit * ORACLE_PRICE_SCALE) / oraclePrice, c, l],
    [token, BASE_USDC, (LARGE_USD * unit * ORACLE_PRICE_SCALE) / oraclePrice, c, l],
  ];
  const fills: { in: bigint; out: bigint }[] = [];
  for (const [i, [tokenIn, tokenOut, amountIn, di, dout]] of legs.entries()) {
    if (i > 0) await pause(CALL_GAP_MS);
    const out = await veloraOut(tokenIn, tokenOut, amountIn, di, dout, fetchFn);
    if (out === null) return null;
    fills.push({ in: amountIn, out });
  }
  return { buySmall: fills[0]!, buyLarge: fills[1]!, sellSmall: fills[2]!, sellLarge: fills[3]! };
}

/**
 * Copy mainnet's aggregator prices onto the mirror router for the market whose quote is oldest, once it's QUOTE_EVERY_S
 * old. A market with no route, or a mid far from the oracle, keeps its old quote (the router refuses it after an hour).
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
  const ms = d.markets.filter((m) => m.mirror && !m.vault);
  if (!ms.length) return [];
  const [block, current] = await Promise.all([
    client.getBlock(),
    Promise.all(ms.map((m) => client.readContract({ address: router, abi: mirrorRouterAbi, functionName: 'quoteOf', args: [m.collateral.address] }))),
  ]);
  let k = 0;
  for (let i = 1; i < ms.length; i++) if (current[i]!.updatedAt < current[k]!.updatedAt) k = i;
  if (block.timestamp - BigInt(current[k]!.updatedAt) < QUOTE_EVERY_S) return [];
  const m = ms[k]!;

  const actions: MirrorAction[] = [];
  const done = () => {
    console.log(`[quotes ${d.chainId}] ${actions.map((a) => `${a.market} ${a.action}${a.error ? ` FAILED (${a.error})` : ''}`).join(' | ')}`);
    return actions;
  };
  try {
    const price = await client.readContract({ address: m.params.oracle, abi: oracleAbi, functionName: 'price' });
    const fills = await marketFills(m, price, opts.fetchFn ?? fetch);
    const q = fills && fitQuote(fills, 10n ** BigInt(m.loan.decimals));
    if (!q) {
      actions.push({ market: m.symbol, action: 'quote', error: 'no mainnet route' });
      return done();
    }
    const gap = q.mid > price ? q.mid - price : price - q.mid;
    if (gap * 10_000n > price * MAX_MID_GAP_BPS) {
      actions.push({ market: m.symbol, action: 'quote', error: 'mainnet mid over 25% from the oracle' });
      return done();
    }
    if (Date.now() > (opts.deadline ?? Infinity)) {
      actions.push({ market: m.symbol, action: 'quote', error: 'out of time' });
      return done();
    }
    const data = encodeFunctionData({ abi: mirrorRouterAbi, functionName: 'setQuotes', args: [[m.collateral.address], [{ ...q, updatedAt: 0 }]] });
    const hash = await send(router, data, 'quotes');
    const r = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
    actions.push(r.status === 'success' ? { market: m.symbol, action: 'quote', txHash: hash } : { market: m.symbol, action: 'quote', error: `tx ${hash} reverted` });
  } catch (err) {
    actions.push({ market: m.symbol, action: 'quote', error: shortError(err) });
  }
  return done();
}
