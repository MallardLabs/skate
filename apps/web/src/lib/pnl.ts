import { collateralValue, positionLeg, readOraclePrices, toHuman, type ActivityItem, type SkateDeployment, type SkateMarket } from "@skate/sdk";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Address, PublicClient } from "viem";
import { useActivity } from "./activity";
import { useNetwork, useSkateClient } from "./skate";

/*
 * Unrealized P&L for open positions, one per holder (the account, the wallet, an older account). Nothing on-chain
 * records an entry price, so the cost basis is rebuilt from the user's Morpho history: the holder's actions since its
 * position was last empty (following a move back to where it came from), each valued at the Morpho oracle price of its
 * own block.
 *
 *   costBasis = Σ (collateralDelta × price − debtDelta)
 *
 * A chunk order is one entry whose totals include its later fills: each fill is valued at its own block, and the
 * placing transaction's own part at the entry's block.
 *
 * Skipped: liquidations and gentle trims (they return nothing to the user, so what they cost shows up as lost
 * equity), moves into a skate9 account (the same position, nothing put in), and skate9's fee borrows on older
 * accounts (a cost, not money the user took out). skate9's fee on a trade is a cost too: it's added back to what the
 * action put in.
 *   pnl       = equity now − costBasis
 *
 * Swaps fill near the oracle, so the swap fee paid on each action isn't counted as a loss; interest is.
 */


const signedValue = (collateral: bigint, price: bigint) =>
  collateral < 0n ? -collateralValue(-collateral, price) : collateralValue(collateral, price);

const priced = (i: ActivityItem) => i.kind !== "liquidation" && i.kind !== "trim" && i.kind !== "move" && i.kind !== "fee";

/** One transaction's part of an entry, at its own block. */
interface Part {
  blockNumber: bigint;
  collateralDelta: bigint;
  debtDelta: bigint;
  fee: bigint;
  feeCollateral: bigint;
}

/** An entry's parts: a chunk order's placing transaction (its totals less the fills) and each later fill. */
export function partsOf(i: ActivityItem): Part[] {
  const fills = i.chunks?.fills ?? [];
  const own: Part = { blockNumber: i.blockNumber, collateralDelta: i.collateralDelta, debtDelta: i.debtDelta, fee: i.fee ?? 0n, feeCollateral: i.feeCollateral ?? 0n };
  for (const f of fills) {
    own.collateralDelta -= f.collateralDelta;
    own.debtDelta -= f.debtDelta;
    own.fee -= f.fee;
    own.feeCollateral -= f.feeCollateral;
  }
  return [own, ...fills];
}

/** Net USDG put in (raw units), or null if a price is missing. */
export function costBasis(leg: readonly ActivityItem[], priceAt: (block: bigint) => bigint | undefined): bigint | null {
  let sum = 0n;
  for (const i of leg) {
    if (!priced(i)) continue;
    for (const part of partsOf(i)) {
      const p = priceAt(part.blockNumber);
      if (p === undefined) return null;
      // skate9's fee is a cost, not money the user took out: in USDG it's debt they didn't receive or proceeds that
      // didn't repay debt; in the asset it's collateral withdrawn that didn't reach them.
      sum += signedValue(part.collateralDelta, p) + collateralValue(part.feeCollateral, p) - (part.debtDelta - part.fee);
    }
  }
  return sum;
}

export type PnlStatus = "loading" | "ready" | "unavailable";

export interface PositionBasis {
  status: PnlStatus;
  /** Cost basis in USD (USDG), when ready. */
  basisUsd: number | null;
  /** Unix ms of the current position's first action. */
  openedAt?: number;
}

/** Every block a leg's cost basis needs a price at: each priced entry's, and each chunk fill's. */
export const basisBlocks = (leg: readonly ActivityItem[]) => [...new Set(leg.filter(priced).flatMap((i) => partsOf(i).map((p) => p.blockNumber)))];

const PRICE_PREFIX = "skate9:price:";

/**
 * A block's oracle price as an earlier visit read it (a block's price doesn't change). Anything on this origin can
 * write localStorage: only a whole number comes back (2026-10-29 final F-08).
 */
export function storedPrice(key: string): bigint | undefined {
  try {
    const v = localStorage.getItem(PRICE_PREFIX + key);
    return v && /^\d{1,78}$/.test(v) ? BigInt(v) : undefined;
  } catch {
    return undefined;
  }
}

function storePrice(key: string, price: bigint) {
  try {
    localStorage.setItem(PRICE_PREFIX + key, price.toString());
  } catch {
    // Storage full or blocked: the price is still cached for this page.
  }
}

/**
 * The oracle's price at each of `blocks` on `market`, each cached forever under its own chain/market/block key (shared
 * by P&L and Activity, and kept across reloads), so only blocks not seen before are read: with readOraclePrices, from
 * the oracle's feed logs, since the public RPC keeps only minutes of archive state. A block nothing can price is left
 * out.
 */
export async function pricesAt(
  qc: QueryClient,
  client: PublicClient,
  d: SkateDeployment,
  chainId: number,
  market: SkateMarket,
  blocks: readonly bigint[],
): Promise<Map<bigint, bigint>> {
  const key = (b: bigint) => ["oracle-price", chainId, market.id, b.toString()];
  const kept = (b: bigint) => `${chainId}:${market.id.toLowerCase()}:${b}`;
  const stored = (b: bigint) => storedPrice(kept(b));
  const missing = blocks.filter((b) => qc.getQueryData(key(b)) === undefined && stored(b) === undefined);
  const fresh = missing.length ? await readOraclePrices(client, market.params.oracle, missing, { fromBlock: BigInt(d.deployedAtBlock) }) : new Map<bigint, bigint>();
  for (const [b, p] of fresh) storePrice(kept(b), p);
  const ps = await Promise.all(
    blocks.map((b) =>
      qc
        .fetchQuery({
          queryKey: key(b),
          staleTime: Number.POSITIVE_INFINITY,
          gcTime: Number.POSITIVE_INFINITY,
          queryFn: () => {
            const p = fresh.get(b) ?? stored(b);
            if (p === undefined) throw new Error(`No ${market.symbol} oracle price at block ${b}`);
            return p;
          },
        })
        .catch(() => undefined),
    ),
  );
  return new Map(blocks.flatMap((b, i) => (ps[i] === undefined ? [] : [[b, ps[i]] as const])));
}

/** One open position to price: `key` names it in the result, `holder` is whose position it is. */
export interface BasisInput {
  key: string;
  market: SkateMarket;
  holder: Address;
  collateral: bigint;
}

/**
 * Cost basis per position (by `key`) for the given open positions. One query per position prices its blocks with
 * readOraclePrices: rebuilt from the oracle's feed logs, since the public RPC keeps only minutes of archive state.
 * Each historical price is cached forever under its own chain/market/block key, so a new action only prices its own
 * block. A block nothing can price makes the position "unavailable".
 *
 * `collateral` is each position's current on-chain collateral: if the replayed history doesn't end there yet, the
 * activity read is behind and the basis waits rather than showing a wrong number.
 */
export function useCostBasis(open: readonly BasisInput[]): Record<string, PositionBasis> {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const qc = useQueryClient();
  const activity = useActivity();

  const legs = useMemo(
    () =>
      activity.data
        ? open.map(({ market, holder, collateral }) => {
            const leg = positionLeg(activity.data, market, holder);
            const last = leg.at(-1);
            return { market, leg, blocks: basisBlocks(leg), synced: !!last?.after && last.after.collateral === collateral };
          })
        : null,
    [activity.data, open],
  );

  const prices = useQueries({
    queries: (legs ?? []).map(({ market, blocks, synced }) => ({
      queryKey: ["pnl-prices", chainId, market.id, blocks.map(String)],
      enabled: !!client && !!deployment && synced && blocks.length > 0,
      staleTime: Number.POSITIVE_INFINITY,
      gcTime: Number.POSITIVE_INFINITY,
      retry: 1,
      queryFn: () => pricesAt(qc, client!, deployment!, chainId, market, blocks),
    })),
  });

  const out: Record<string, PositionBasis> = {};
  for (const [idx, { key: sym, market }] of open.entries()) {
    if (!legs) {
      out[sym] = { status: activity.isError ? "unavailable" : "loading", basisUsd: null };
      continue;
    }
    const { leg, blocks, synced } = legs[idx]!;
    const openedAt = leg[0]?.timestamp !== undefined ? leg[0].timestamp * 1000 : undefined;
    const q = prices[idx];
    if (!synced || blocks.length === 0) {
      out[sym] = { status: activity.isFetching ? "loading" : "unavailable", basisUsd: null, openedAt };
    } else if (q?.data) {
      const basis = costBasis(leg, (b) => q.data.get(b));
      out[sym] =
        basis === null
          ? { status: "unavailable", basisUsd: null, openedAt }
          : { status: "ready", basisUsd: toHuman(basis, market.loan.decimals), openedAt };
    } else {
      out[sym] = { status: q?.isError ? "unavailable" : "loading", basisUsd: null, openedAt };
    }
  }
  return out;
}

/**
 * P&L too small to call: under 50 cents and a percentage that rounds to 0.0% (just the cents when there's no
 * percentage). It reads "$0.00" / "0.0%", with no sign and in neutral text, never a red "−0.0%" (a fresh position is a
 * few cents down from the swap).
 */
export const isFlatPnl = (usd: number, pct: number | null) => Math.abs(usd) < 0.5 && (pct === null || Math.abs(pct) < 0.0005);

export type PnlTone = "up" | "down" | "flat";
export const pnlTone = (usd: number, pct: number | null): PnlTone => (isFlatPnl(usd, pct) ? "flat" : usd > 0 ? "up" : "down");

export interface Pnl {
  usd: number;
  /** Null when nothing net was put in. */
  pct: number | null;
  tone: PnlTone;
}

/** P&L from equity and basis. `usd` and `pct` are exact (they sum into the totals); `tone` says how to show them. */
export function pnlFrom(equityUsd: number, basis: PositionBasis | undefined): Pnl | null {
  if (!basis || basis.status !== "ready" || basis.basisUsd === null) return null;
  const usd = equityUsd - basis.basisUsd;
  const pct = basis.basisUsd > 0 ? usd / basis.basisUsd : null;
  return { usd, pct, tone: pnlTone(usd, pct) };
}
