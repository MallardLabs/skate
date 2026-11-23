/**
 * Moving a whole position to another market with the same collateral and loan token (account v12's migrateMarket):
 * who can move what, where it can go, and the words the Move tab and the nudges say. Pure, apart from the hooks at
 * the end. The SDK plans the move (planMoveMarket) and builds it (accountMigrateMarketTx).
 */
import {
  holderVersion,
  isPriced,
  leverageLimits,
  marketKey,
  marketLabel,
  movePayDown,
  moveTargets,
  suggestMove,
  toHuman,
  type AccountHolder,
  type AnyMarketSnapshot,
  type Holder,
  type MovePlan,
  type MoveSource,
  type MoveSuggestion,
  type SkateDeployment,
  type SkateMarket,
  type UserPosition,
} from "@skate/sdk";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { fmtAmount, fmtUsdg } from "../components/portfolio/fmt";
import { fmtPct, fmtUsd } from "./format";
import { hasPosition, marketMeta, useHolder, useHoldings, useMarketReads, useNetwork, type MarketReads, type MarketViews, type PositionView } from "./skate";

/** The first account version that moves a position between markets. */
export const MOVE_MARKET_FROM = 12;

/**
 * The current account, when it can move positions between markets (v12 on): null for an older version (it gets the
 * upgrade path instead), the wallet, or a deployment without accounts.
 */
export function moveAccount(d: SkateDeployment | undefined, holder: Holder | undefined): AccountHolder | null {
  if (!d?.accounts || holder?.kind !== "account" || holder.previous) return null;
  const v = holderVersion(d, holder);
  return v !== null && v >= MOVE_MARKET_FROM && v === d.accounts.version ? holder : null;
}

/**
 * Where a view's position moves from, for a move to another market through `account` (moveAccount): the account's
 * own position, the wallet's, or the old account's (once deployed: only that one can let the new one take over).
 * Null for anything else (an account on an older version than the previous one, or no v12 account).
 */
export function moveSourceOf(view: Pick<PositionView, "role" | "holder">, account: AccountHolder | null): MoveSource | null {
  if (!account) return null;
  if (view.role === "current") return account.deployed && view.holder.address.toLowerCase() === account.address.toLowerCase() ? "account" : null;
  if (view.role === "wallet") return "wallet";
  if (view.role === "previous" && view.holder.kind === "account" && view.holder.deployed) return "previous";
  return null;
}

/** The account's own position on a market (by Morpho id), when it holds something there; else undefined. */
export type ExistingOn = (marketId: string) => UserPosition | undefined;

/**
 * The account's positions on each market, from the holdings' current views: what a move to that market merges into
 * (planMoveMarket's `existing`). Nothing for a market the account doesn't hold, or whose view isn't the account's.
 */
export function existingFrom(ms: readonly MarketViews[] | undefined, account: Pick<AccountHolder, "address"> | null): ExistingOn {
  const byId = new Map<string, UserPosition>();
  for (const m of ms ?? []) {
    const v = m.current;
    if (account && v.holder.address.toLowerCase() === account.address.toLowerCase() && hasPosition(v.position)) byId.set(m.market.id.toLowerCase(), v.position);
  }
  return (id) => byId.get(id.toLowerCase());
}

/** One market a position can move to, as the Move tab lists it. */
export interface MoveTargetRow {
  market: SkateMarket;
  key: string;
  /** "NVDA Galaxy". */
  label: string;
  /** LLTV as a fraction, and the leverage the app lets a position take there. */
  lltv: number;
  maxLeverage: number;
  snap: AnyMarketSnapshot | null;
  borrowApy: number | null;
  /** Loan token the market can still lend (raw). */
  liquidity: bigint | null;
  /**
   * Loan token to pay down so the position, merged with the account's own there, lands at the move's default LTV
   * (movePayDown); null without a price.
   */
  payDown: bigint | null;
  /** The account's own position there, which the move joins. */
  existing: UserPosition | null;
  /** Why it can't be picked now (a few words), or null. */
  disabled: string | null;
}

/** Whether a target takes moves in: listed on the factory (its snapshot's openCheck) and not retired here. */
const takesMoves = (m: SkateMarket, s: AnyMarketSnapshot | null) => !marketMeta(m.symbol).retired && s?.openCheck !== "unlisted";

/**
 * The markets `from`'s position can move to (moveTargets), each with what the Move tab shows and whether it can be
 * picked: an unlisted market is left out; one that couldn't be read, has no price, or hasn't the loan token to lend
 * what the move would borrow there, even after paying down to the default LTV, shows disabled with a short reason.
 */
export function moveTargetRows(p: {
  d: Pick<SkateDeployment, "markets">;
  from: Pick<SkateMarket, "id" | "params">;
  position: UserPosition;
  source: MoveSource;
  reads: Pick<MarketReads, "priced" | "unpriced" | "failed"> | undefined;
  existing?: ExistingOn;
}): MoveTargetRow[] {
  return moveTargets(p.d, p.from)
    .map((market): MoveTargetRow => {
      const key = marketKey(market);
      const snap: AnyMarketSnapshot | null = p.reads?.priced[key] ?? p.reads?.unpriced[key] ?? null;
      const lltv = Number(market.params.lltv) / 1e18;
      const row = {
        market,
        key,
        label: marketLabel(market),
        lltv,
        maxLeverage: leverageLimits(market.params.lltv).recommendedMax,
        snap,
        borrowApy: snap?.borrowApy ?? null,
        liquidity: snap?.liquidity ?? null,
        payDown: null,
        existing: p.existing?.(market.id) ?? null,
        disabled: null,
      };
      if (!snap) return { ...row, disabled: p.reads ? "Couldn't read it" : "Loading" };
      if (!isPriced(snap)) return { ...row, disabled: "No price right now" };
      if (snap.trimsUnknown) return { ...row, disabled: "Couldn't read its trims" };
      if (snap.openCheck === "unknown") return { ...row, disabled: "Couldn't check it's open" };
      const payDown = movePayDown({ to: snap, position: p.position, existing: row.existing ?? undefined, source: p.source });
      // What the move borrows there: the moved debt less the pay-down (a pay-down past it goes to the existing debt).
      const debt = p.position.borrowShares > 0n ? p.position.debt : 0n;
      const borrows = payDown !== null && debt > payDown ? debt - payDown : 0n;
      const short = borrows > snap.liquidity;
      return { ...row, payDown, disabled: short ? `Not enough ${market.loan.symbol} to borrow there` : null };
    })
    .filter((r) => takesMoves(r.market, r.snap));
}

/** "62.5% LLTV, 2.6× max". */
export const targetSub = (r: Pick<MoveTargetRow, "lltv" | "maxLeverage">) =>
  `${Number((r.lltv * 100).toFixed(1))}% LLTV, ${(Math.floor(r.maxLeverage * 10) / 10).toFixed(1)}× max`;

/** The fit choices' names, for the "How to fit" switch. */
export const fitName = (fit: "walletLoan" | "walletCollateral" | "sell", m: Pick<SkateMarket, "symbol" | "loan">) =>
  fit === "walletLoan" ? `Wallet ${m.loan.symbol}` : fit === "walletCollateral" ? `Add ${m.symbol}` : `Sell ${m.symbol}`;

/** What the plan's fit takes, in a few words: "Pays 1,240 USDG of debt.", "Adds 6.2 NVDA.", "Sells 6.9 NVDA." */
export function fitLine(plan: Pick<MovePlan, "fit" | "args">, m: Pick<SkateMarket, "symbol" | "loan" | "collateral">): string | null {
  const dec = m.collateral.decimals;
  if (plan.fit === "walletLoan") return `Pays ${fmtUsdg(plan.args.pullLoan, m.loan.symbol, m.loan.decimals)} of debt from your wallet.`;
  if (plan.fit === "walletCollateral") return `Adds ${fmtAmount(plan.args.pullCollateral, dec)} ${m.symbol} from your wallet.`;
  if (plan.fit === "sell") return `Sells ${fmtAmount(plan.args.sell, dec)} ${m.symbol} in the move.`;
  return null;
}

/**
 * skate9's fee on the move: "Free" when it pays none (the account's own position, or an older account's, with no
 * sale), else its worth at the oracle price and what it's taken in.
 */
export function moveFeeText(plan: Pick<MovePlan, "fees">, m: Pick<SkateMarket, "symbol" | "loan" | "collateral">): string {
  const f = plan.fees;
  const inCollateral = f.walletFee + f.saleFeeCollateral;
  if (inCollateral === 0n && f.saleFee === 0n) return "Free";
  const parts = [
    ...(inCollateral > 0n ? [`${fmtAmount(inCollateral, m.collateral.decimals)} ${m.symbol}`] : []),
    ...(f.saleFee > 0n ? [fmtUsdg(f.saleFee, m.loan.symbol, m.loan.decimals)] : []),
  ].join(" and ");
  return f.total === null ? parts : `${fmtUsd(toHuman(f.total, m.loan.decimals), { cents: true })} (${parts})`;
}

/** Why a planned move can't go (MovePlan.blocked), in a few words. */
export function blockedText(b: NonNullable<MovePlan["blocked"]>, m: Pick<SkateMarket, "loan">): string {
  if (b === "liquidity") return `Not enough ${m.loan.symbol} to borrow there`;
  if (b === "wallet") return "Not enough in wallet";
  return "Market not open to moves";
}

/**
 * The flash loan a move takes for the whole debt comes from what Morpho holds idle, across every market: a debt
 * larger than that waits (B:L-23, as a move in does).
 */
export const flashShort = (position: Pick<UserPosition, "debt" | "borrowShares">, idle: bigint | undefined) =>
  idle !== undefined && position.borrowShares > 0n && position.debt > idle;

/* NUDGES */

/** A nudge's line: "Market closing. Move to NVDA Thesis." or "Save 2.1% on NVDA. Move?" */
export function nudgeText(s: Pick<MoveSuggestion, "reason" | "saving" | "to">, from: Pick<SkateMarket, "symbol">): string {
  if (s.reason === "delisted") return `Market closing. Move to ${marketLabel(s.to.market)}.`;
  return `Save ${fmtPct(s.saving, 1)} on ${from.symbol}. Move?`;
}

/** Where a cheaper-rate nudge's dismissal is kept: per holder and market, on this chain. */
export const nudgeKey = (chainId: number, holder: string, marketId: string) =>
  `skate9:movehint:${chainId}:${holder.toLowerCase()}:${marketId.toLowerCase()}`;

const nudgeListeners = new Set<() => void>();

/** Whether the owner dismissed the cheaper-rate nudge at `key`. Storage that can't be read counts as not dismissed. */
export function nudgeDismissed(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** Remember a dismissed nudge. Storage that can't be written forgets it on reload. */
export function dismissNudge(key: string): void {
  try {
    localStorage.setItem(key, "1");
  } catch {
    /* private mode or storage full: dismissed for this page only */
  }
  nudgeListeners.forEach((l) => l());
}

const subscribeNudges = (cb: () => void) => {
  nudgeListeners.add(cb);
  return () => void nudgeListeners.delete(cb);
};

/**
 * Whether to nudge a position to move, and where (suggestMove over the snapshots of its move targets): a delisted
 * market's always; a cheaper one's until the owner dismisses it. Null with no v12 account, or nothing to say.
 */
export function moveNudge(p: {
  view: Pick<PositionView, "snap" | "position" | "role" | "holder" | "market">;
  account: AccountHolder | null;
  d: Pick<SkateDeployment, "markets"> | undefined;
  reads: Pick<MarketReads, "priced" | "unpriced"> | undefined;
  dismissed: boolean;
  /** The account's own positions, which a move to their market merges into. */
  existing?: ExistingOn;
}): MoveSuggestion | null {
  const source = moveSourceOf(p.view, p.account);
  if (!source || !p.d || !p.reads) return null;
  const targets = moveTargets(p.d, p.view.market)
    .filter((m) => !marketMeta(m.symbol).retired)
    .map((m) => p.reads!.priced[marketKey(m)] ?? p.reads!.unpriced[marketKey(m)])
    .filter((s): s is AnyMarketSnapshot => !!s);
  const s = suggestMove({ from: p.view.snap, position: p.view.position, targets, source, existing: p.existing });
  if (!s || (s.reason === "cheaper" && p.dismissed)) return null;
  return s;
}

/** The current account when it moves between markets (moveAccount). */
export function useMoveAccount(): AccountHolder | null {
  const { deployment } = useNetwork();
  const holder = useHolder();
  return moveAccount(deployment, holder.data);
}

/** The account's own positions by market (existingFrom), from the holdings it already reads. */
export function useExisting(account: AccountHolder | null): ExistingOn {
  const holdings = useHoldings();
  return useMemo(() => existingFrom(holdings.data, account), [holdings.data, account]);
}

/** `view`'s nudge (moveNudge), with a dismiss for the cheaper-rate one, remembered in this browser. */
export function useMoveNudge(view: PositionView) {
  const { chainId, deployment } = useNetwork();
  const account = useMoveAccount();
  const reads = useMarketReads();
  const existing = useExisting(account);
  const key = nudgeKey(chainId, view.holder.address, view.market.id);
  const dismissed = useSyncExternalStore(
    subscribeNudges,
    () => nudgeDismissed(key),
    () => false,
  );
  const nudge = useMemo(
    () => moveNudge({ view, account, d: deployment, reads: reads.data, dismissed, existing }),
    [view, account, deployment, reads.data, dismissed, existing],
  );
  const dismiss = useCallback(() => dismissNudge(key), [key]);
  return { nudge, dismiss };
}
