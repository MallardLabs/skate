import {
  leverageLimits,
  planIncrease,
  positionMetrics,
  PriceDeviationError,
  readMarketSnapshot,
  readPosition,
  StalePriceError,
  toHuman,
  type IncreasePlan,
  type SkateMarket,
  type UserPosition,
} from "@skate/sdk";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { parseUnits, type Address } from "viem";
import { friendlyError } from "../../lib/errors";
import { EARN_REF_LEV } from "../../lib/earn";
import { fmtLev } from "../../lib/format";
import { authorizeNonceFor, openTx, spenderFor } from "../../lib/positionTx";
import {
  hasPosition,
  isYieldMarket,
  increaseOptions,
  useHolder,
  useNetwork,
  usePositions,
  useQuoter,
  useRefreshSkate,
  useSkateClient,
  useSnapshots,
  useWalletState,
} from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";
import { useDebounced } from "../../lib/useDebounced";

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
  lev: number;
  increase: boolean;
  /** A yield loop (Earn) rather than a long. */
  loop: boolean;
  collateral: bigint;
  decimals: number;
  valueUsd: number;
  liqPrice: number | null;
}

export interface PlanProblem {
  lead: string;
  body?: string;
  /** The price is too old to add leverage: the form's frozen-price notice already says so. */
  stale?: boolean;
}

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
 * Everything behind the trade widget: inputs, the debounced plan, the checks that gate the button, and the bundle
 * runner. State resets when the market changes.
 */
export function useTrade(market: SkateMarket) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const snaps = useSnapshots();
  const snap = snaps.data?.[market.symbol];
  const positions = usePositions();
  const view = positions.data?.find((p) => p.market.symbol === market.symbol);
  const existing = view?.position;
  const position = existing ?? ZERO;
  // New money goes where this market's position lives: the skate9 account, or the wallet for an older position.
  const primary = useHolder();
  const holder = view?.holder ?? primary.data;
  const wallet = useWalletState(market, holder);
  const quoter = useQuoter();
  const refresh = useRefreshSkate();
  const limits = useMemo(() => leverageLimits(market.params.lltv), [market.params.lltv]);
  const lltv = Number(market.params.lltv) / 1e18;

  const [asset, setAsset] = useState<DepositAsset>("loan");
  const [amount, setAmount] = useState("");
  const [lev, setLev] = useState(() => defaultLeverage(market));
  const [slip, setSlip] = useState<number>(30);
  const [unlimited, setUnlimited] = useState(false);
  const [tx, setTx] = useState<TxInfo | null>(null);

  const onSuccess = useCallback(() => {
    setAmount("");
    void refresh();
  }, [refresh]);
  const runner = useTxRunner(onSuccess);

  // A new market starts from a clean form (adjusting state during render, so there's no stale frame).
  const [forSymbol, setForSymbol] = useState(market.symbol);
  if (forSymbol !== market.symbol) {
    setForSymbol(market.symbol);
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

  const inputs = useMemo(() => ({ asset, amountRaw: amountRaw.toString(), lev, slip }), [asset, amountRaw, lev, slip]);
  const settled = useDebounced(inputs, 300);
  const plan = useQuery({
    queryKey: [
      "plan",
      chainId,
      market.symbol,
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
        ...increaseOptions(market.symbol),
        quoter: quoter!,
      });
      return { ...p, symbol: market.symbol };
    },
  });
  // keepPreviousData can hand back another market's plan for a moment; never show it.
  const planData = plan.data?.symbol === market.symbol && amountRaw > 0n && !plan.isError ? plan.data : undefined;
  const planCurrent = !!planData && !plan.isPlaceholderData && settled === inputs;

  const equityUsd =
    amountRaw > 0n && snap ? (asset === "collateral" ? toHuman(amountRaw, token.decimals) * snap.priceUsd : toHuman(amountRaw, 6)) : 0;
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
  if (!snap) disabledReason = "Loading…";
  else if (amountRaw === 0n) disabledReason = "Enter an amount";
  else if (overBalance) disabledReason = `Not enough ${token.symbol}`;
  else if (plan.isError && !plan.isFetching) disabledReason = "Can't open right now";
  else if (!planCurrent) disabledReason = "Calculating…";
  else if (liquidityShort) disabledReason = "Not enough liquidity";
  else if (wallet.isPending) disabledReason = "Loading…";

  const problem = plan.isError && amountRaw > 0n ? planProblem(plan.error, lev, market.symbol) : null;

  /** Starts approve → sign → bundle. Returns false when there's nothing to send yet. */
  const loop = isYieldMarket(market.symbol);
  const submit = () => {
    if (!address || !client || !deployment || !wallet.data || !quoter || !planData || !holder || disabledReason) return false;
    const h = holder;
    const w = wallet.data;
    const met = planData.preview.metrics;
    setTx({
      symbol: market.symbol,
      lev,
      increase: !!existingMetrics,
      loop,
      collateral: planData.preview.collateral,
      decimals: market.collateral.decimals,
      valueUsd: Number(met.collateralValue) / 1e6,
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
      errorContext: { symbol: market.symbol },
      build: async (authorization) => {
        // Re-plan against fresh chain state so amounts match the block the transaction lands in.
        const fresh = await readMarketSnapshot(client, deployment, market);
        const pos = await readPosition(client, deployment, fresh, h.address);
        const p = await planIncrease({
          snap: fresh,
          position: pos,
          addCollateral: asset === "collateral" ? amountRaw : 0n,
          addLoan: asset === "loan" ? amountRaw : 0n,
          targetLeverage: lev,
          slippageBps: slip,
          ...increaseOptions(market.symbol),
          quoter,
        });
        return openTx(deployment, market, h, p, authorization);
      },
    });
    return true;
  };

  return {
    market,
    chainId,
    snap,
    snapsError: snaps.isError && !snap,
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
