import { collateralValue, readOraclePrices, toHuman, type ActivityItem, type PositionState, type SkateMarket } from "@skate/sdk";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useActivity } from "./activity";
import { useNetwork, useSkateClient } from "./skate";

/*
 * Unrealized P&L for open positions. Nothing on-chain records an entry price, so the cost basis is rebuilt from the
 * user's Morpho history: every action since the position was last empty, each valued at the Morpho oracle price of
 * its own block.
 *
 *   costBasis = Σ (collateralDelta × price − debtDelta)
 *
 * Skipped: liquidations and gentle trims (they return nothing to the user, so what they cost shows up as lost
 * equity), moves into a skate9 account (the same position, nothing put in), and skate9's fee borrows on older
 * accounts (a cost, not money the user took out). skate9's fee on a trade is a cost too: it's added back to what the
 * action put in.
 *   pnl       = equity now − costBasis
 *
 * Swaps fill near the oracle, so the swap fee paid on each action isn't counted as a loss; interest is.
 */

const isEmpty = (s: PositionState) => s.collateral === 0n && s.borrowShares === 0n;

/** The current position's actions in one market (oldest first): everything after the last time it was emptied. */
export function currentLeg(activity: readonly ActivityItem[], market: SkateMarket): ActivityItem[] {
  const id = market.id.toLowerCase();
  const leg: ActivityItem[] = [];
  // Activity is newest first: walk back until the action that last left the position empty.
  for (const i of activity) {
    if (i.market?.id.toLowerCase() !== id) continue;
    if (i.after && isEmpty(i.after)) break;
    leg.push(i);
  }
  return leg.reverse();
}

const signedValue = (collateral: bigint, price: bigint) =>
  collateral < 0n ? -collateralValue(-collateral, price) : collateralValue(collateral, price);

/** Net USDG put in (raw units), or null if a price is missing. */
export function costBasis(leg: readonly ActivityItem[], priceAt: (block: bigint) => bigint | undefined): bigint | null {
  let sum = 0n;
  for (const i of leg) {
    if (i.kind === "liquidation" || i.kind === "trim" || i.kind === "move" || i.kind === "fee") continue;
    const p = priceAt(i.blockNumber);
    if (p === undefined) return null;
    // skate9's fee is a cost, not money the user took out: in USDG it's debt they didn't receive or proceeds that
    // didn't repay debt; in the asset it's collateral withdrawn that didn't reach them.
    sum += signedValue(i.collateralDelta, p) + collateralValue(i.feeCollateral ?? 0n, p) - (i.debtDelta - (i.fee ?? 0n));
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

const blocksOf = (leg: readonly ActivityItem[]) => [
  ...new Set(leg.filter((i) => i.kind !== "liquidation" && i.kind !== "trim" && i.kind !== "move" && i.kind !== "fee").map((i) => i.blockNumber)),
];

/**
 * Cost basis per market symbol for the given open positions. One query per market prices its blocks with
 * readOraclePrices: rebuilt from the oracle's feed logs, since the public RPC keeps only minutes of archive state.
 * Each historical price is cached forever under its own chain/market/block key, so a new action only prices its own
 * block. A block nothing can price makes the market "unavailable".
 *
 * `collateral` is each position's current on-chain collateral: if the replayed history doesn't end there yet, the
 * activity read is behind and the basis waits rather than showing a wrong number.
 */
export function useCostBasis(open: readonly { market: SkateMarket; collateral: bigint }[]): Record<string, PositionBasis> {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const qc = useQueryClient();
  const activity = useActivity();

  const legs = useMemo(
    () =>
      activity.data
        ? open.map(({ market, collateral }) => {
            const leg = currentLeg(activity.data, market);
            const last = leg.at(-1);
            return { market, leg, blocks: blocksOf(leg), synced: !!last?.after && last.after.collateral === collateral };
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
      queryFn: async () => {
        const key = (b: bigint) => ["oracle-price", chainId, market.id, b.toString()];
        const missing = blocks.filter((b) => qc.getQueryData(key(b)) === undefined);
        const fresh = missing.length
          ? await readOraclePrices(client!, market.params.oracle, missing, { fromBlock: BigInt(deployment!.deployedAtBlock) })
          : new Map<bigint, bigint>();
        const ps = await Promise.all(
          blocks.map((b) =>
            qc.fetchQuery({
              queryKey: key(b),
              staleTime: Number.POSITIVE_INFINITY,
              gcTime: Number.POSITIVE_INFINITY,
              queryFn: () => {
                const p = fresh.get(b);
                if (p === undefined) throw new Error(`No ${market.symbol} oracle price at block ${b}`);
                return p;
              },
            }),
          ),
        );
        return new Map(blocks.map((b, i) => [b, ps[i]!]));
      },
    })),
  });

  const out: Record<string, PositionBasis> = {};
  for (const [idx, { market }] of open.entries()) {
    const sym = market.symbol;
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
