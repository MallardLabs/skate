// The rate keeper's mirrored markets (RATE_MIRRORS): testnet markets that copy a Robinhood Chain mainnet Morpho market's
// supply and borrow, as the Base mirror does (mirror/decide.ts decidePosition, reused as is). The testnet market keeps
// AdaptiveCurveIrm, so matching mainnet's utilization is what makes its rate follow mainnet's. The keeper's own position
// stands in for mainnet's lenders and borrowers; testers' positions come on top. Mainnet's totals are copied only where
// two configured mainnet RPCs read them alike at one block, and pass plausibility bounds (docs/trust-assumptions.md).
import { accrue, irmAbi, morphoAbi, ORACLE_PRICE_SCALE, robinhoodMainnetView, type MarketState } from '@skate/sdk';
import { createPublicClient, type Address, type Hex, type PublicClient } from 'viem';
import { robinhood } from 'viem/chains';
import { agreedValue, keeperTransport } from '../keeper/chain';
import { decidePosition, type PositionPlan } from '../mirror/decide';
import type { RateMarketState } from './chain';
import { MIRROR_MAX_SUPPLY } from './config';
import { IRM } from './decide';

/** One mainnet market as the RPCs agree on it, at the shared block. */
export interface MainnetMarketRead {
  /** Morpho's stored totals (not accrued). */
  stored: MarketState;
  /** The borrow rate its IRM gives those totals, per second (1e18). */
  rate: bigint;
  /** Its params' loan token and LLTV, checked against the testnet market. */
  loanToken: Address;
  lltv: bigint;
}

/** Mainnet's supply and borrow brought to the testnet's time, ready to copy. */
export interface MainnetTotals {
  supply: bigint;
  borrow: bigint;
  rate: bigint;
}

/**
 * An RPC whose head is further than this under the freshest one is left out (a few minutes of Robinhood Chain's
 * blocks): its old state neither holds the others back nor gets copied.
 */
const LAG_BLOCKS = 600n;
/** The shared block sits this far under the heads, so every node behind a load-balanced RPC has it. */
const MARGIN_BLOCKS = 4n;
/** AdaptiveCurveIrm's highest borrow rate (per second, 1e18): a mainnet rate past it is a bad read. */
const MAX_RATE = BigInt(Math.ceil(IRM.maxRateAtTarget * IRM.curveSteepness * 1e18));

const readKey = (r: MainnetMarketRead) => [...Object.values(r.stored), r.rate, r.loanToken.toLowerCase(), r.lltv].join(':');

/**
 * Each of `ids` on Robinhood Chain mainnet's Morpho, as at least two of `urls` read it (one when only one is configured;
 * keeper/chain.ts agreedValue), all at one block under the lower of the two freshest heads, so two honest RPCs agree on
 * totals that move every block. By lowercase id; an Error where they don't agree. Never throws.
 */
export async function readMainnetMarkets(
  urls: readonly string[],
  ids: readonly Hex[],
  morpho: Address = robinhoodMainnetView.morpho,
): Promise<Map<string, MainnetMarketRead | Error>> {
  const out = new Map<string, MainnetMarketRead | Error>();
  if (!ids.length) return out;
  const clients = urls.map((url) => createPublicClient({ chain: robinhood, transport: keeperTransport([url], true) }) as PublicClient);
  const heads = (await Promise.allSettled(clients.map((c) => c.getBlockNumber()))).map((h) => (h.status === 'fulfilled' ? h.value : undefined));
  const top = heads.reduce<bigint | undefined>((a, h) => (h !== undefined && (a === undefined || h > a) ? h : a), undefined);
  const fresh = (h: bigint | undefined): h is bigint => h !== undefined && top !== undefined && h + LAG_BLOCKS >= top;
  const freshHeads = heads.filter(fresh).sort((a, b) => (b > a ? 1 : -1));
  const at = freshHeads.length ? freshHeads[Math.min(2, freshHeads.length) - 1]! - MARGIN_BLOCKS : null;
  const views = await Promise.all(
    clients.map((c, i) => (at !== null && fresh(heads[i]) && heads[i]! >= at ? readView(c, ids, morpho, at) : Promise.resolve(null))),
  );
  for (const [k, id] of ids.entries()) {
    out.set(id.toLowerCase(), agreedValue(views.map((v) => v?.[k]), readKey));
  }
  return out;
}

/** One RPC's reads of every id at `blockNumber`; undefined where a read failed. */
async function readView(client: PublicClient, ids: readonly Hex[], morpho: Address, blockNumber: bigint): Promise<(MainnetMarketRead | undefined)[]> {
  return Promise.all(
    ids.map(async (id) => {
      try {
        const [m, p] = await Promise.all([
          client.readContract({ address: morpho, abi: morphoAbi, functionName: 'market', args: [id], blockNumber }),
          client.readContract({ address: morpho, abi: morphoAbi, functionName: 'idToMarketParams', args: [id], blockNumber }),
        ]);
        const stored: MarketState = { totalSupplyAssets: m[0], totalSupplyShares: m[1], totalBorrowAssets: m[2], totalBorrowShares: m[3], lastUpdate: m[4], fee: m[5] };
        const [loanToken, collateralToken, oracle, irm, lltv] = p;
        const rate = await client.readContract({
          address: irm,
          abi: irmAbi,
          functionName: 'borrowRateView',
          args: [{ loanToken, collateralToken, oracle, irm, lltv }, stored],
          blockNumber,
        });
        return { stored, rate, loanToken, lltv };
      } catch {
        return undefined;
      }
    }),
  );
}

/**
 * What the keeper copies for `market` from mainnet's read: its totals accrued to `now` (the testnet block's time, so
 * both sides compare), or an Error when the read is missing or fails a plausibility bound: another loan token or LLTV
 * than the testnet market's, borrow over supply, supply over MIRROR_MAX_SUPPLY, or a rate no AdaptiveCurveIrm gives.
 */
export function mainnetTotals(
  read: MainnetMarketRead | Error | undefined,
  market: Pick<RateMarketState['market'], 'params' | 'loan'>,
  now: bigint,
  mainnetLoanToken: Address = robinhoodMainnetView.usdg,
): MainnetTotals | Error {
  if (read === undefined) return new Error('not read in time');
  if (read instanceof Error) return read;
  if (read.loanToken.toLowerCase() !== mainnetLoanToken.toLowerCase()) return new Error('mainnet market lends another token');
  if (read.lltv !== market.params.lltv) return new Error(`LLTV ${pct(read.lltv)} on mainnet, ${pct(market.params.lltv)} here`);
  if (read.rate > MAX_RATE) return new Error(`implausible borrow rate ${read.rate}`);
  const t = accrue(read.stored, read.rate, now);
  if (t.totalBorrowAssets > t.totalSupplyAssets) return new Error('mainnet borrow over its supply');
  if (t.totalSupplyAssets > BigInt(MIRROR_MAX_SUPPLY) * 10n ** BigInt(market.loan.decimals)) return new Error(`mainnet supply over ${MIRROR_MAX_SUPPLY.toLocaleString('en-US')}`);
  return { supply: t.totalSupplyAssets, borrow: t.totalBorrowAssets, rate: read.rate };
}

const pct = (lltv: bigint) => `${Number((lltv * 1000n) / 10n ** 18n) / 10}%`;

/** The keeper's moves on a mirrored market: decidePosition over the keeper's own position there. */
export function planMirror(s: RateMarketState, main: MainnetTotals): PositionPlan {
  return decidePosition({
    mainnet: { supply: main.supply, borrow: main.borrow },
    testnet: { supply: s.supply, borrow: s.borrow },
    keeper: { supply: s.keeperSupply, borrow: s.keeperDebt },
    collateralValue: (s.keeperCollateral * s.oraclePrice) / ORACLE_PRICE_SCALE,
    lltv: s.market.params.lltv,
    loanDecimals: s.market.loan.decimals,
  });
}

/**
 * Collateral (raw) worth `value` of the loan token at `price`, a little over, so the oracle moving before it lands
 * doesn't leave the borrow short (as the Base mirror sizes it).
 */
export const collateralFor = (value: bigint, price: bigint): bigint => (value * ORACLE_PRICE_SCALE * 101n) / (price * 100n) + 1n;
