import {
  accountOpenChunkedTx,
  ChunksHeldError,
  collateralValue,
  leverageLimits,
  marketKey,
  planChunks,
  planIncrease,
  positionMetrics,
  PriceDeviationError,
  readMarketSnapshot,
  readPosition,
  readSessionCalendar,
  requirePrice,
  StalePriceError,
  toHuman,
  type AnyMarketSnapshot,
  type ChunkPlan,
  type Holder,
  type IncreasePlan,
  type MarketSnapshot,
  type Quoter,
  type SessionCalendar,
  type SignedAuthorization,
  type SkateDeployment,
  type SkateMarket,
  type TxRequest,
  type UserPosition,
} from "@skate/sdk";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { parseUnits, type Address } from "viem";
import { friendlyError } from "../../lib/errors";
import { EARN_REF_LEV } from "../../lib/earn";
import { fmtLev, fmtUsd } from "../../lib/format";
import { CHUNKS_PAUSED, type ChunksHold } from "../../lib/hours";
import { addFeeBps, assertMatchesPreview, authorizeNonceFor, openTx, planShownIncrease, spenderFor, type ShownAdd } from "../../lib/positionTx";
import {
  belongsTo,
  hasPosition,
  isCurrentHolder,
  isYieldMarket,
  increaseOptions,
  tradeFeeBpsFor,
  useHolder,
  useMarketViews,
  useNetwork,
  useQuoter,
  useRefreshSkate,
  useSkateClient,
  useKeeperGate,
  useMarketReads,
  useTrimState,
  useWalletState,
  type MarketViews,
} from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";
import { saveOrderMeta, useHasLiveOrder, useSessionCalendar, type OrderMeta } from "../../lib/orders";
import { useDebounced } from "../../lib/useDebounced";
import { fmtLevShort } from "./lib";

const ZERO: UserPosition = { collateral: 0n, borrowShares: 0n, debt: 0n };

/**
 * Slippage against the quote. Whatever the setting, the plan also caps the swap's worst case at MAX_EQUITY_LOSS_BPS of
 * equity, so a loose limit at high leverage can't hand a sandwich more than that.
 */
export const SLIPPAGE = [10, 30, 50, 100] as const;

/** Where the slider starts: 2× for a long, Earn's reference 5× for a yield loop, within the market's cap. */
export const defaultLeverage = (m: SkateMarket) =>
  Math.min(isYieldMarket(m.symbol) ? EARN_REF_LEV : 2, Math.floor(leverageLimits(m.params.lltv).recommendedMax * 100) / 100);

export type DepositAsset = "collateral" | "loan";

/** What the transaction view shows: captured at submit, so it survives the form clearing on success. */
export interface TxInfo {
  symbol: string;
  /** The market's key (marketKey), for the Portfolio link. */
  key: string;
  lev: number;
  increase: boolean;
  /** A yield loop (Earn) rather than a long. */
  loop: boolean;
  collateral: bigint;
  decimals: number;
  valueUsd: number;
  liqPrice: number | null;
  /** Set when the trade went out as chunks: the order then lives in the island. */
  chunks?: number;
}

/** How the trade fills: one swap now, or chunks. */
export type Route = "now" | "chunks";

/**
 * A chunk plan in the shape the summary and preview read (the whole order, once every chunk has filled). Its worst case
 * prices the owner's first chunk at its own limit, wider than the keeper's (2026-10-29 S-16), and the rest at the
 * keeper's.
 */
export function chunkAsPlan(c: ChunkPlan, addC: bigint, addU: bigint, oraclePrice: bigint): IncreasePlan {
  const swapCost = c.totalIn - collateralValue(c.chunkedOut, oraclePrice);
  const firstIn = c.first.routeIn ?? 0n;
  const worstCaseSwapCost = (firstIn * BigInt(c.firstMaxLossBps) + (c.totalIn - firstIn) * BigInt(c.rest.maxOracleDeviationBps)) / 10_000n;
  return {
    args: {
      equityCollateral: addC,
      equityLoan: addU,
      borrowAssets: c.first.borrowAssets + c.rest.borrowAssets,
      minCollateralOut: c.chunkedOut,
      minPriceX36: c.first.minPriceX36,
      deadline: c.first.deadline,
    },
    preview: {
      collateral: c.preview.collateral,
      debt: c.preview.debt,
      metrics: c.preview.metrics,
      swapCost: swapCost > 0n ? swapCost : 0n,
      worstCaseSwapCost,
      oracleDeviationBps: c.chunkDeviationBps,
      maxLossBps: Math.max(c.firstMaxLossBps, c.rest.maxOracleDeviationBps),
      ...(c.skateFee > 0n && { skateFee: c.skateFee }),
    },
  };
}

/** An add as the user approved it: what, where, and what the preview showed. */
export interface AddOrder {
  deployment: SkateDeployment;
  market: SkateMarket;
  /** The current holder: new money goes nowhere else. */
  holder: Holder;
  asset: DepositAsset;
  amountRaw: bigint;
  lev: number;
  slip: number;
  /** As a chunk order (the account's openChunked) rather than one trade. */
  chunked: boolean;
  shown: ShownAdd;
}

/** Fresh chain reads for a build, and the quoter. */
export interface AddReads {
  snapshot: () => Promise<MarketSnapshot>;
  position: (snap: MarketSnapshot) => Promise<UserPosition>;
  /** The current factory's session calendar (readSessionCalendar): a stock market's chunk order is sized on it. */
  calendar: () => Promise<SessionCalendar>;
  quoter: Quoter;
}

/**
 * Re-plan an add on fresh chain state, so its amounts match the block it lands in, and turn it into the transaction.
 * It refuses anything the user didn't approve: a holder other than the current one, skate9's fee above the one shown
 * (the open signs today's as its cap), or a plan that borrows or lands more than a hair off the preview. A v9 open
 * carries the plan's LTV ceiling.
 */
export async function buildAdd(o: AddOrder, reads: AddReads, authorization?: SignedAuthorization): Promise<{ tx: TxRequest; meta: OrderMeta | null }> {
  const { deployment: d, market, holder: h } = o;
  if (!isCurrentHolder(d, h)) throw new Error("Open on the current account. Move this position first.");
  const fresh = await reads.snapshot();
  const position = await reads.position(fresh);
  const p = {
    snap: fresh,
    position,
    addCollateral: o.asset === "collateral" ? o.amountRaw : 0n,
    addLoan: o.asset === "loan" ? o.amountRaw : 0n,
    targetLeverage: o.lev,
    slippageBps: o.slip,
    // Only a market without the factory's price guard dates its allowance from the last close, holidays included (D-18).
    ...increaseOptions(fresh, fresh.openCheck === null ? (await reads.calendar()).closures : []),
    tradeFeeBps: addFeeBps(o.shown, tradeFeeBpsFor(fresh, h)),
    quoter: reads.quoter,
  };
  if (o.chunked && h.kind === "account") {
    // On a stock market the order lasts past the next reopen, from the factory's own calendar, or holds with a short
    // reason when it can't (ChunksHeldError, 2026-10-29 final F-05).
    const c = await planChunks({ ...p, calendar: await reads.calendar() });
    if (!c) throw new Error("Nothing to buy");
    assertMatchesPreview(o.shown, { borrowAssets: c.first.borrowAssets + c.rest.borrowAssets, leverage: c.preview.metrics.leverage }, market.loan.decimals);
    // The island shows the order's leverage and expected saving; the chain only knows amounts.
    const meta = { symbol: market.symbol, lev: o.lev, chunks: c.chunks, saving: c.saving.toString(), placedAt: Date.now() };
    return { tx: accountOpenChunkedTx({ deployment: d, market, account: h }, c), meta };
  }
  const plan = await planShownIncrease(o.shown, p);
  return { tx: openTx(d, market, h, plan, authorization), meta: null };
}

/**
 * Whether an add may go to `holder` for `wallet`: never a holder or positions left from the last wallet (A:H674), and
 * only the current holder. The positions behind the form may be the same wallet's last answer while a refresh loads
 * (every snapshot refresh): that's fine, the build reads the position fresh.
 */
export function maySend(d: SkateDeployment, wallet: Address, holder: Holder, views: { data?: MarketViews | null }): boolean {
  const shown = views.data?.current.holder;
  return belongsTo(d, wallet, holder) && isCurrentHolder(d, holder) && (!shown || belongsTo(d, wallet, shown));
}

/**
 * Why chunks aren't offered on this trade, in the words the form shows, or null: a hold before planning (useKeeperGate's
 * `held`: the calendar ran out, or the market's guard couldn't be read) or the plan's own (ChunksHeldError: the hours
 * unread, the calendar ending first, a closure too long for the chunks). A calendar still loading says nothing yet.
 */
export function chunksHeldText(held: ChunksHold | null, err: unknown): string | null {
  if (err instanceof ChunksHeldError) return err.message;
  if (held === "calendar") return CHUNKS_PAUSED;
  if (held === "guard" || held === "failed") return new ChunksHeldError("unread").message;
  return null;
}

export interface PlanProblem {
  lead: string;
  body?: string;
  /** The price is too old to add leverage: the form's frozen-price notice already says so. */
  stale?: boolean;
}

/**
 * Whether the frozen-price notice above the form already says what a plan's problem does: a price the account won't
 * add on, by its age or by any answer of the factory's open check but "ok" (frozenPriceText names each, 2026-10-29
 * final N-4). One notice, not two.
 */
export const frozenNoticeSays = (problem: PlanProblem | null | undefined, snap: Pick<MarketSnapshot, "priceStale" | "openCheck"> | undefined): boolean =>
  !!problem?.stale && (!!snap?.priceStale || (!!snap?.openCheck && snap.openCheck !== "ok"));

function planProblem(err: unknown, lev: number, symbol: string): PlanProblem {
  if (err instanceof PriceDeviationError || err instanceof StalePriceError) {
    // "What happened. What to do." splits into the notice's lead and body.
    const [lead = "", ...rest] = friendlyError(err, { symbol }).split(/(?<=\.) /);
    return { lead: lead.replace(/\.$/, ""), body: rest.join(" ") || undefined, stale: err instanceof StalePriceError };
  }
  if (/not above the current leverage/i.test(String(err))) {
    return { lead: `Your position is already above ${fmtLev(lev)}`, body: "Pick a higher leverage, or reduce it in Portfolio." };
  }
  return { lead: friendlyError(err) };
}

/**
 * Whether the form reads the account's own trims switch: when the market has trims, and when the snapshot couldn't
 * read them, as they may act and the preview's trims row hides only for an owner who switched them off (2026-10-29
 * final F-03).
 */
export const readsTrimState = (snap: Pick<MarketSnapshot, "trims" | "trimsUnknown"> | undefined): boolean => !!snap?.trims || !!snap?.trimsUnknown;

/**
 * Everything behind the trade widget: inputs, the debounced plan, the checks that gate the button, and the bundle
 * runner. State resets when the market changes.
 */
export function useTrade(market: SkateMarket) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const marketReads = useMarketReads();
  // A market whose oracle doesn't answer has a snapshot without a price: nothing is planned on it here.
  const mkey = marketKey(market);
  const snap = marketReads.data?.priced[mkey];
  const anySnap: AnyMarketSnapshot | undefined = snap ?? marketReads.data?.unpriced[mkey];
  const unpriced = !snap && !!anySnap;
  const views = useMarketViews(mkey);
  // New money always goes to the current holder (the skate9 account, or the wallet on a deployment without accounts),
  // whoever else holds this market: anyone can put dust in the wallet or an old account.
  const primary = useHolder();
  const holder = primary.data;
  const view = views.data?.current.holder.address === holder?.address ? views.data?.current : undefined;
  const existing = view?.position;
  const position = existing ?? ZERO;
  // skate9's fee on each trade: the current account version's.
  const tradeFeeBps = snap ? tradeFeeBpsFor(snap, holder) : 0;
  // The account's owner switched trims off on this market: an open keeps them off.
  const trimState = useTrimState(holder?.kind === "account" && holder.deployed ? holder.address : undefined, market, readsTrimState(snap));
  const trimsOff = !!trimState.data?.off;
  // The factory's holidays and calendar end, which size a stock market's chunk order (planChunks needs them there).
  const calendar = useSessionCalendar();
  // What the keeper holds: chunk fills out of a session market's hours (and when they resume), and anything while the
  // chain lags.
  const gate = useKeeperGate(anySnap, calendar.data?.closures);
  const wallet = useWalletState(market, holder);
  const quoter = useQuoter();
  const refresh = useRefreshSkate();
  const limits = useMemo(() => leverageLimits(market.params.lltv), [market.params.lltv]);
  const lltv = Number(market.params.lltv) / 1e18;
  const loanDecimals = market.loan.decimals;

  const [asset, setAsset] = useState<DepositAsset>("loan");
  const [amount, setAmount] = useState("");
  const [lev, setLev] = useState(() => defaultLeverage(market));
  const [slip, setSlip] = useState<number>(30);
  const [unlimited, setUnlimited] = useState(false);
  const [tx, setTx] = useState<TxInfo | null>(null);
  // The user's pick between one trade and chunks; chunks are preselected whenever they're offered.
  const [routePick, setRoutePick] = useState<Route | null>(null);

  const onSuccess = useCallback(() => {
    setAmount("");
    void refresh();
  }, [refresh]);
  const runner = useTxRunner(onSuccess);

  // A new market starts from a clean form (adjusting state during render, so there's no stale frame).
  const [forKey, setForKey] = useState(mkey);
  if (forKey !== mkey) {
    setForKey(mkey);
    setAmount("");
    setLev(defaultLeverage(market));
  }

  const token = asset === "collateral" ? market.collateral : market.loan;
  const amountRaw = useMemo(() => {
    try {
      return amount && Number(amount) > 0 ? parseUnits(amount, token.decimals) : 0n;
    } catch {
      return 0n;
    }
  }, [amount, token.decimals]);
  const balance = wallet.data ? (asset === "collateral" ? wallet.data.collateralBalance : wallet.data.loanBalance) : undefined;
  const allowance = wallet.data ? (asset === "collateral" ? wallet.data.collateralAllowance : wallet.data.loanAllowance) : undefined;

  const inputs = useMemo(() => ({ asset, amountRaw: amountRaw.toString(), lev, slip, tradeFeeBps }), [asset, amountRaw, lev, slip, tradeFeeBps]);
  const settled = useDebounced(inputs, 300);
  const plan = useQuery({
    queryKey: [
      "plan",
      chainId,
      mkey,
      settled,
      snap?.timestamp.toString(),
      position.collateral.toString(),
      position.borrowShares.toString(),
    ],
    enabled: !!snap && !!quoter && BigInt(settled.amountRaw) > 0n,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async (): Promise<IncreasePlan & { symbol: string }> => {
      const raw = BigInt(settled.amountRaw);
      const p = await planIncrease({
        snap: snap!,
        position,
        addCollateral: settled.asset === "collateral" ? raw : 0n,
        addLoan: settled.asset === "loan" ? raw : 0n,
        targetLeverage: settled.lev,
        slippageBps: settled.slip,
        ...increaseOptions(snap!, calendar.data?.closures),
        tradeFeeBps: settled.tradeFeeBps,
        quoter: quoter!,
      });
      return { ...p, symbol: mkey };
    },
  });
  // The account takes one order per market: while one is filling, this trade can only go out at once.
  const orderLive = useHasLiveOrder(holder?.kind === "account" ? market.id : undefined);
  // Chunks need a skate9 account (the keeper fills the rest through it, on Robinhood Chain testnet and Base Sepolia),
  // and on a stock market a holiday calendar read and not run out: past it no fill lands, and v10 still places the order.
  // The plan waits for the session calendar's read (or its failure, which it holds on as unread).
  const chunkable = holder?.kind === "account" && !orderLive && !gate.chunksHeld;
  const calendarRead = calendar.isSuccess || calendar.isError;
  // Another holder of this market (the wallet, an older account): a separate position, moved or closed in Portfolio.
  const elsewhere = views.data?.others[0] ?? null;
  const chunkQuery = useQuery({
    queryKey: [
      "chunks",
      chainId,
      mkey,
      settled,
      snap?.timestamp.toString(),
      position.collateral.toString(),
      position.borrowShares.toString(),
      calendar.dataUpdatedAt,
    ],
    enabled: chunkable && calendarRead && !!snap && !!quoter && BigInt(settled.amountRaw) > 0n,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => {
      const raw = BigInt(settled.amountRaw);
      const c = await planChunks({
        snap: snap!,
        position,
        addCollateral: settled.asset === "collateral" ? raw : 0n,
        addLoan: settled.asset === "loan" ? raw : 0n,
        targetLeverage: settled.lev,
        slippageBps: settled.slip,
        ...increaseOptions(snap!, calendar.data?.closures),
        tradeFeeBps: settled.tradeFeeBps,
        quoter: quoter!,
        calendar: calendar.data,
      });
      return { plan: c, symbol: mkey };
    },
  });
  const chunk =
    chunkable && chunkQuery.data?.symbol === mkey && amountRaw > 0n && !chunkQuery.isError && chunkQuery.data.plan?.offer
      ? chunkQuery.data.plan
      : null;
  // One trade too far below the oracle (the pool can't take it at once): only chunks are offered.
  const tooBig = !!chunk && (chunk.singleRefused || (plan.isError && plan.error instanceof PriceDeviationError));
  const route: Route = chunk && (tooBig || routePick !== "now") ? "chunks" : "now";
  const chunkCurrent = !!chunk && !chunkQuery.isPlaceholderData && settled === inputs;

  // keepPreviousData can hand back another market's plan for a moment; never show it.
  const singleData = plan.data?.symbol === mkey && amountRaw > 0n && !plan.isError ? plan.data : undefined;
  const chunkData = useMemo(
    () =>
      chunk && snap
        ? chunkAsPlan(chunk, asset === "collateral" ? amountRaw : 0n, asset === "loan" ? amountRaw : 0n, snap.oraclePrice)
        : undefined,
    [chunk, snap, asset, amountRaw],
  );
  const planData = route === "chunks" ? chunkData : singleData;
  const planCurrent = route === "chunks" ? chunkCurrent : !!planData && !plan.isPlaceholderData && settled === inputs;

  const equityUsd =
    amountRaw > 0n && snap ? (asset === "collateral" ? toHuman(amountRaw, token.decimals) * snap.priceUsd : toHuman(amountRaw, loanDecimals)) : 0;
  // Leverage-only risk, valid before any amount is typed (ignores swap fees).
  const liqDistance = lev > 1 ? 1 - (lev - 1) / (lev * lltv) : null;
  const liqPriceEstimate = snap && liqDistance !== null ? snap.priceUsd * (1 - liqDistance) : null;

  const existingMetrics = useMemo(
    () => (existing && hasPosition(existing) && snap ? positionMetrics(market, existing, snap.oraclePrice) : null),
    [existing, snap, market],
  );

  const overBalance = amountRaw > 0n && balance !== undefined && amountRaw > balance;
  const liquidityShort = !!planData && !!snap && planData.args.borrowAssets > snap.liquidity;

  let disabledReason: string | null = null;
  if (!snap) disabledReason = unpriced ? "No price right now" : "Loading…";
  else if (amountRaw === 0n) disabledReason = "Enter an amount";
  else if (overBalance) disabledReason = `Not enough ${token.symbol}`;
  else if (route === "now" && plan.isError && !plan.isFetching) disabledReason = "Can't open right now";
  else if (!planCurrent) disabledReason = "Calculating…";
  // The summary's Borrowable row says what's missing; the button says what's there (Base's mirror markets lend little).
  else if (liquidityShort) {
    const left = toHuman(snap.liquidity, loanDecimals);
    disabledReason = `Only ${fmtUsd(left, { cents: left < 100 })} to borrow`;
  } else if (wallet.isPending || (!!address && !views.data)) disabledReason = "Loading…";

  // When chunks can take a trade that's too big for one, that's an offer, not a problem.
  const problem = plan.isError && amountRaw > 0n && route === "now" ? planProblem(plan.error, lev, market.symbol) : null;

  /** Starts approve → sign → bundle. Returns false when there's nothing to send yet. */
  const loop = isYieldMarket(market.symbol);
  const submit = () => {
    if (!address || !client || !deployment || !wallet.data || !quoter || !planData || !holder || disabledReason) return false;
    // Never a holder left over from the last wallet (A:H674), and only the one new money goes to.
    if (!maySend(deployment, address as Address, holder, views)) return false;
    const h = holder;
    const w = wallet.data;
    const met = planData.preview.metrics;
    const chunked = route === "chunks" && h.kind === "account" && !!chunk;
    // What the user approved: the build refuses a higher fee or a plan that moved.
    const order: AddOrder = {
      deployment,
      market,
      holder: h,
      asset,
      amountRaw,
      lev,
      slip,
      chunked,
      shown: { feeBps: settled.tradeFeeBps, borrowAssets: planData.args.borrowAssets, leverage: met.leverage },
    };
    // The island's leverage and saving for a chunk order, written only once the order is on chain.
    let meta: OrderMeta | null = null;
    setTx({
      ...(chunked && { chunks: chunk.chunks }),
      symbol: market.symbol,
      key: mkey,
      lev,
      increase: !!existingMetrics,
      loop,
      collateral: planData.preview.collateral,
      decimals: market.collateral.decimals,
      valueUsd: toHuman(met.collateralValue, loanDecimals),
      liqPrice: met.liquidationPrice,
    });
    void runner.run({
      deployment,
      chainId,
      user: address as Address,
      client,
      approve:
        allowance !== undefined && allowance < amountRaw
          ? { token: token.address, symbol: token.symbol, amount: amountRaw, unlimited, spender: spenderFor(deployment, h) }
          : undefined,
      authorizeNonce: authorizeNonceFor(h, w),
      submitLabel: loop ? (existingMetrics ? "Add to loop" : "Open loop") : existingMetrics ? "Increase position" : "Open position",
      title: existingMetrics
        ? `Increase ${market.symbol} to ${fmtLevShort(lev)}`
        : `${loop ? "Loop" : "Open"} ${fmtLevShort(lev)} ${market.symbol}`,
      errorContext: { symbol: market.symbol, chunks: chunked },
      onConfirmed: () => {
        if (meta) saveOrderMeta(h.address, market.id, meta);
      },
      build: async (authorization) => {
        const built = await buildAdd(
          order,
          {
            snapshot: () => readMarketSnapshot(client, deployment, market).then(requirePrice),
            position: (fresh) => readPosition(client, deployment, fresh, h.address),
            calendar: () => readSessionCalendar(client, deployment),
            quoter,
          },
          authorization,
        );
        meta = built.meta;
        return built.tx;
      },
    });
    return true;
  };

  return {
    market,
    chainId,
    deployment,
    /** Who takes this trade: the current skate9 account (the wallet on a deployment without accounts). */
    holder,
    /** skate9's fee on this trade, in bps (0 for the wallet). */
    tradeFeeBps,
    /** Trims are switched off on this market: the summary doesn't show where they'd start. */
    trimsOff,
    /** Why chunk fills would wait now, and a word for opens while the chain lags (null when nothing holds them). */
    gate,
    snap,
    snapsError: marketReads.isError && !snap,
    /** The market's oracle gives no price right now: its snapshot was read, but nothing can be planned on it. */
    unpriced,
    wallet: wallet.data,
    connected: !!address,
    limits,
    lltv,
    existing,
    existingMetrics,
    asset,
    setAsset: (a: DepositAsset) => {
      setAsset(a);
      setAmount("");
    },
    token,
    amount,
    setAmount,
    amountRaw,
    balance,
    lev,
    setLev,
    slip,
    setSlip,
    unlimited,
    setUnlimited,
    settled,
    plan: planData,
    planCurrent,
    /** Chunks on offer for this trade (null when one trade is the only sensible route). */
    chunk,
    route,
    tooBig,
    /** Switch between one trade and chunks (not possible when the trade is too big for one). */
    setRoute: setRoutePick,
    /** One trade's plan, for the route row's "Now" side. */
    single: singleData,
    /** Another holder's position in this market, kept apart from this trade (moved or closed in Portfolio). */
    elsewhere,
    /** This market already has a chunk order filling, so only one trade is offered. */
    orderLive,
    /**
     * Why chunks aren't offered on this trade, in a few words to show under it (chunksHeldText; CHUNKS_PAUSED's case
     * included), or null. One trade stays on offer.
     */
    chunksHeld: holder?.kind === "account" && !orderLive && amountRaw > 0n ? chunksHeldText(gate.held, chunkQuery.error) : null,
    problem,
    equityUsd,
    liqDistance,
    liqPriceEstimate,
    overBalance,
    liquidityShort,
    disabledReason,
    submit,
    runner,
    tx,
  };
}

export type Trade = ReturnType<typeof useTrade>;
