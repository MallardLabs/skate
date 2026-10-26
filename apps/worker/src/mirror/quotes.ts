// The mirror router's quotes (contracts/src/mocks/SkateMirrorRouter.sol): every few minutes the keeper asks Base
// mainnet's aggregator (KyberSwap) what a buy and a sale of each market's token would fill at, at two sizes, and copies
// the fit onto the router: the mid (mainnet's market price, which keeps moving while a stock feed is frozen), each
// side's spread at zero size and its cost per dollar of size. Testnet trades then cost what they would on mainnet.
import { mirrorRouterAbi, ORACLE_PRICE_SCALE, oracleAbi, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import { encodeFunctionData, type Address, type PublicClient } from 'viem';
import type { Env } from '../env';
import { shortError } from '../keeper/chain';
import { BASE_SEPOLIA, chainSigningSender } from '../keeper/chains';
import { keeperAccount, normalizePrivateKey } from '../keeper/run';
import { receiptWait } from '../keeper/send';
import type { MirrorAction } from '../types';

/** USDC on Base mainnet, the loan token the mirror's markets copy. */
export const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const KYBER = 'https://aggregator-api.kyberswap.com/base/api/v1/routes';
const WAD = 10n ** 18n;
/** The two trade sizes the fit is taken at, in whole dollars. */
export const SMALL_USD = 10_000n;
export const LARGE_USD = 100_000n;
/** Quotes are copied this often; the router refuses one an hour old. */
export const QUOTE_EVERY_S = 240n;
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

/** A quote close enough to the one in force that copying it isn't worth a transaction yet (under QUOTE_EVERY_S old). */
export function quoteMoved(prev: RouterQuote, next: RouterQuote): boolean {
  const rel = (a: bigint, b: bigint, bps: bigint) => (a > b ? a - b : b - a) * 10_000n > (b === 0n ? 1n : b) * bps;
  return rel(next.mid, prev.mid, 5n) || rel(next.buySpread, prev.buySpread, 2_000n) || rel(next.sellSpread, prev.sellSpread, 2_000n);
}

/** KyberSwap's output for `amountIn` of `tokenIn` on Base mainnet, or null without a route. */
export async function kyberOut(tokenIn: Address, tokenOut: Address, amountIn: bigint, fetchFn: typeof fetch = fetch): Promise<bigint | null> {
  const url = `${KYBER}?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`;
  const res = await fetchFn(url, { headers: { 'x-client-id': 'skate9' }, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) return null;
  const body = (await res.json()) as { data?: { routeSummary?: { amountOut?: string } } };
  const out = body.data?.routeSummary?.amountOut;
  return out ? BigInt(out) : null;
}

/** One market's four mainnet fills, sized at the testnet oracle price; null if any has no route. */
async function marketFills(m: SkateMarket, oraclePrice: bigint, fetchFn: typeof fetch): Promise<Fills | null> {
  const unit = 10n ** BigInt(m.loan.decimals);
  const token = m.mirror!.token;
  const buy = async (dollars: bigint) => {
    const amountIn = dollars * unit;
    const out = await kyberOut(BASE_USDC, token, amountIn, fetchFn);
    return out === null ? null : { in: amountIn, out };
  };
  const sell = async (dollars: bigint) => {
    const amountIn = (dollars * unit * ORACLE_PRICE_SCALE) / oraclePrice;
    const out = await kyberOut(token, BASE_USDC, amountIn, fetchFn);
    return out === null ? null : { in: amountIn, out };
  };
  const [buySmall, buyLarge, sellSmall, sellLarge] = await Promise.all([buy(SMALL_USD), buy(LARGE_USD), sell(SMALL_USD), sell(LARGE_USD)]);
  return buySmall && buyLarge && sellSmall && sellLarge ? { buySmall, buyLarge, sellSmall, sellLarge } : null;
}

/**
 * Copy mainnet's aggregator prices onto the mirror router, once its quotes are QUOTE_EVERY_S old: one setQuotes for
 * every market whose fit moved (or has aged), keeping the old quote where mainnet gave no route or a mid far from the
 * oracle.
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
  const block = await client.getBlock();
  const now = block.timestamp;
  const current = await Promise.all(
    ms.map((m) => client.readContract({ address: router, abi: mirrorRouterAbi, functionName: 'quoteOf', args: [m.collateral.address] })),
  );
  if (current.every((q) => now - BigInt(q.updatedAt) < QUOTE_EVERY_S)) return [];
  const prices = await Promise.all(ms.map((m) => (client as PublicClient).readContract({ address: m.params.oracle, abi: oracleAbi, functionName: 'price' })));

  const actions: MirrorAction[] = [];
  const collaterals: Address[] = [];
  const quotes: (RouterQuote & { updatedAt: number })[] = [];
  // Four aggregator calls a market: a couple of markets at a time keeps KyberSwap from rate-limiting the run.
  for (let i = 0; i < ms.length; i += 2) {
    await Promise.all(
      ms.slice(i, i + 2).map(async (m, j) => {
        const k = i + j;
        try {
          const fills = await marketFills(m, prices[k]!, opts.fetchFn ?? fetch);
          const q = fills && fitQuote(fills, 10n ** BigInt(m.loan.decimals));
          if (!q) return void actions.push({ market: m.symbol, action: 'quote', error: 'no mainnet route' });
          const gap = q.mid > prices[k]! ? q.mid - prices[k]! : prices[k]! - q.mid;
          if (gap * 10_000n > prices[k]! * MAX_MID_GAP_BPS) {
            return void actions.push({ market: m.symbol, action: 'quote', error: 'mainnet mid over 25% from the oracle' });
          }
          const prev = current[k]!;
          const aged = now - BigInt(prev.updatedAt) >= QUOTE_EVERY_S * 5n;
          if (!aged && !quoteMoved(prev, q)) return;
          collaterals.push(m.collateral.address);
          quotes.push({ ...q, updatedAt: 0 });
        } catch (err) {
          actions.push({ market: m.symbol, action: 'quote', error: shortError(err) });
        }
      }),
    );
  }
  if (!collaterals.length || Date.now() > (opts.deadline ?? Infinity)) return actions;
  try {
    const hash = await send(router, encodeFunctionData({ abi: mirrorRouterAbi, functionName: 'setQuotes', args: [collaterals, quotes] }), 'quotes');
    const r = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
    actions.push(
      r.status === 'success'
        ? { market: ms.filter((m) => collaterals.includes(m.collateral.address)).map((m) => m.symbol).join(','), action: 'quotes', txHash: hash }
        : { market: 'router', action: 'quotes', error: `tx ${hash} reverted` },
    );
  } catch (err) {
    actions.push({ market: 'router', action: 'quotes', error: shortError(err) });
  }
  console.log(`[quotes ${d.chainId}] ${actions.map((a) => `${a.market} ${a.action}${a.error ? ` FAILED (${a.error})` : ''}`).join(' | ') || 'in step'}`);
  return actions;
}
