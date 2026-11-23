import {
  collateralValue,
  leverageLimits,
  planClose,
  planDecrease,
  planIncrease,
  planRepayClose,
  positionMetrics,
  PriceDeviationError,
  toHuman,
  tradeFee,
  type PositionMetrics,
} from "@skate/sdk";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Wallet } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { parseUnits, type Hash } from "viem";
import { cn } from "../../lib/cn";
import { friendlyError } from "../../lib/errors";
import { cleanDecimal, fmtLev, fmtToken, fmtUsd } from "../../lib/format";
import { useSessionCalendar } from "../../lib/orders";
import { authorizeNonceFor, openTx, planShownIncrease, reduceTx, repayTx, spenderFor, supplyTx, sweepFirst, type ShownAdd } from "../../lib/positionTx";
import {
  canAdd,
  exitFeeBps,
  feeOptions,
  hasPosition,
  increaseOptions,
  isYieldMarket,
  priceDigits,
  useHolderFeeSchedule,
  type PositionView,
} from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";
import { useDebounced } from "../../lib/useDebounced";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { ActionButton, Button, Segmented, Toggle } from "../ui";
import { freshState, round2, SLOT, TxView, useActionContext } from "./actions";
import { exitWithdraw, partialRepay, wideExit } from "./exits";
import { fmtAmount, fmtLiq, fmtUsdg } from "./fmt";
import { NetApyColumn } from "./NetApyColumn";
import { PayoffColumn, type PreviewProps } from "./PayoffColumn";

export interface TabProps {
  view: PositionView;
  metrics: PositionMetrics;
  /** Trims act on this position: the preview shows where they start. */
  trims: boolean;
  onBusy: (busy: boolean) => void;
  onShare: () => void;
}

/** Report a running transaction to the panel (it locks the tabs and keeps the row open). */
function useReportBusy(running: boolean, onBusy: (b: boolean) => void) {
  useEffect(() => onBusy(running), [running, onBusy]);
  useEffect(() => () => onBusy(false), [onBusy]);
}

/** Loan-token amounts in dollars, at the market's loan decimals (D-07). */
const usdIn = (decimals: number) => (raw: bigint) => toHuman(raw, decimals);
const tagOf = (key: string, p: { collateral: bigint; borrowShares: bigint }) => `${key}:${p.collateral}:${p.borrowShares}`;

/** The panel's right half: the payoff for a long, the net APY for a yield loop. */
function PreviewColumn(props: PreviewProps) {
  return isYieldMarket(props.snap.market.symbol) ? <NetApyColumn {...props} /> : <PayoffColumn {...props} />;
}

/** Liquidation price for leverage L at the same equity, before the plan lands: P·(1 − 1/L) / LLTV. */
const estimateLiq = (price: number, L: number, lltv: number) => (L <= 1 ? null : (price * (1 - 1 / L)) / lltv);

/**
 * The opt-in for a sale the default limit refuses (the oracle sits far above the pool): the widest limit the account
 * takes, with its worst case once planned (B:L-12).
 */
function WideLimit({ wide, onWide, worst, decimals }: { wide: boolean; onWide: (v: boolean) => void; worst: bigint | null; decimals: number }) {
  const usd = usdIn(decimals);
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="text-[13px] font-semibold">Wider price limit</p>
        <p className="num text-xs leading-snug text-ink-3">
          {wide && worst !== null ? `Sells up to 20% under the oracle. Worst case ${fmtUsd(usd(worst), { cents: true })}.` : "Sells up to 20% under the oracle."}
        </p>
      </div>
      <Toggle checked={wide} onChange={onWide} label="Wider price limit" />
    </div>
  );
}

function ErrorLine({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-[13px] leading-snug font-medium text-down">
      {children}
    </p>
  );
}

/** The left column's bottom slot: the action button, or Done / Back once a transaction has finished. */
function ActionSlot({ runner, button }: { runner: ReturnType<typeof useTxRunner>; button: ReactNode }) {
  if (!runner.steps) return <div className={SLOT.action}>{button}</div>;
  if (runner.running) return null;
  const failed = runner.steps.some((s) => s.status === "error");
  return (
    <div className={SLOT.action}>
      <Button variant="secondary" size="lg" className="h-12 w-full text-[15px]" onClick={runner.reset}>
        {failed ? "Back" : "Done"}
      </Button>
    </div>
  );
}

/* ---------- Leverage ---------- */

export function LeverageTab({ view, metrics, trims, onBusy, onShare }: TabProps) {
  const { market, snap, position } = view;
  const usd = usdIn(market.loan.decimals);
  const ctx = useActionContext(view);
  // The factory's holidays, for a market without its price guard (increaseOptions, D-18).
  const closures = useSessionCalendar().data?.closures;
  const fees = feeOptions(view);
  const { tradeFeeBps } = fees;
  // A reduce carries no fee cap: it's sized for a rise that lands before its deadline (B:L-14).
  const schedule = useHolderFeeSchedule(view);
  const exitFees = feeOptions(view, exitFeeBps(tradeFeeBps, schedule.data, snap.timestamp));
  // Only the current account takes more leverage: another holder's position moves there first.
  const grows = canAdd(view);
  const limits = leverageLimits(market.params.lltv);
  const lltv = Number(market.params.lltv) / 1e18;
  const current = metrics.leverage;
  const [target, setTarget] = useState(() => round2(Math.min(Math.max(current, 1.1), limits.recommendedMax)));
  const [title, setTitle] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const runner = useTxRunner(ctx.refresh);
  useReportBusy(runner.running, onBusy);

  const dirOf = (t: number) => (Math.abs(t - current) < 0.01 ? "none" : t > current ? "up" : "down");
  const settled = useDebounced(target, 300);
  const direction = dirOf(settled);
  const live = dirOf(target);
  // A reduce the default sale limit refuses can opt into the widest one (B:L-12).
  const [wide, setWide] = useState(false);

  const plan = useQuery({
    queryKey: [
      "plan-adjust",
      ctx.chainId,
      view.key,
      settled,
      wide,
      exitFees.tradeFeeBps,
      snap.timestamp.toString(),
      position.borrowShares.toString(),
      position.collateral.toString(),
    ],
    enabled: direction !== "none" && !!ctx.quoter && (direction === "down" || grows),
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => {
      const tag = tagOf(String(settled), position);
      if (direction === "up")
        return { tag, ...(await planIncrease({ snap, position, targetLeverage: settled, ...increaseOptions(snap, closures), ...fees, quoter: ctx.quoter! })) };
      return { tag, ...(await planDecrease({ snap, position, targetLeverage: settled, ...exitFees, ...wideExit(wide), quoter: ctx.quoter! })) };
    },
  });
  const p = live !== "none" ? plan.data : undefined;
  const ready = !!p && settled === target && p.tag === tagOf(String(target), position);
  const erred = plan.isError && settled === target && live !== "none";
  const refused = erred && live === "down" && plan.error instanceof PriceDeviationError;

  const label = `${live === "up" ? "Increase" : "Reduce"} to ${fmtLev(target)}`;
  const disabledReason =
    live === "none"
      ? "Pick a new leverage"
      : live === "up" && !grows
        ? "Move this position first"
        : !ready
          ? erred
            ? "Can't adjust to this leverage"
            : "Calculating…"
          : live === "up" && "borrowAssets" in p.args && p.args.borrowAssets > snap.liquidity
            ? "Not enough liquidity"
            : !ctx.wallet || !ctx.mine
              ? "Loading wallet…"
              : null;

  const submit = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet || !ctx.quoter || !ctx.address || !ctx.mine) return;
    const user = ctx.address;
    const t = target;
    const up = t > current;
    const w = wide;
    if (up && !grows) return;
    // What the user approved: the build refuses a higher fee or a plan that moved (A:F-03, B:L-13).
    const shown: ShownAdd | null =
      ready && "borrowAssets" in p.args ? { feeBps: tradeFeeBps, borrowAssets: p.args.borrowAssets, leverage: p.preview.metrics.leverage } : null;
    if (up && !shown) return;
    setTitle(label);
    setResult(null);
    void runner
      .run({
        deployment: ctx.deployment,
        chainId: ctx.chainId,
        user,
        client: ctx.client,
        authorizeNonce: authorizeNonceFor(ctx.holder, ctx.wallet),
        submitLabel: label,
        errorContext: { symbol: market.symbol, exit: !up },
        // Re-plan on fresh chain state at send time, not on the preview's.
        build: async (authorization) => {
          const f = await freshState(ctx, { exit: !up });
          if (up) {
            const fp = await planShownIncrease(shown!, {
              ...f,
              targetLeverage: t,
              ...increaseOptions(snap, closures),
              quoter: ctx.quoter!,
            });
            return openTx(ctx.deployment!, market, ctx.holder, fp, authorization);
          }
          const fp = await planDecrease({ ...f, targetLeverage: t, ...wideExit(w), quoter: ctx.quoter! });
          return reduceTx(ctx.deployment!, market, ctx.holder, fp, authorization);
        },
      })
      .then((hash) => hash && setResult(`Leverage set to ${fmtLev(t)}.`));
  };

  const shown = live === "none" ? current : target;
  const after = ready ? p.preview.metrics : null;
  const liq = live === "none" ? metrics.liquidationPrice : after ? after.liquidationPrice : estimateLiq(snap.priceUsd, target, lltv);

  return (
    <>
      <div className={SLOT.controls}>
        {runner.steps ? (
          <TxView steps={runner.steps} chainId={ctx.chainId} symbol={market.symbol} title={title} result={result} />
        ) : (
          <div className="flex flex-col gap-[18px]">
            <p className="flex items-end gap-3 pt-1.5">
              <LeverageReadout value={shown} className="text-[34px]" />
              <span className="num pb-0.5 text-sm font-medium text-ink-3">{live === "none" ? "now" : `from ${fmtLev(current)}`}</span>
            </p>
            <LeverageRuler
              value={target}
              onChange={setTarget}
              min={1.1}
              max={limits.recommendedMax}
              now={current}
              label="Target leverage"
              valueText={`${target.toFixed(2)} times, now ${current.toFixed(2)} times${liq ? `, liquidation near ${priceDigits(market.symbol) ? fmtLiq(liq, priceDigits(market.symbol)) : fmtUsd(liq)}` : ""}`}
            />
            {erred && <ErrorLine>{friendlyError(plan.error, { symbol: market.symbol, exit: direction === "down" })}</ErrorLine>}
            {live === "down" && (refused || wide) && (
              <WideLimit wide={wide} onWide={setWide} worst={ready && "worstCaseSwapCost" in p.preview ? p.preview.worstCaseSwapCost : null} decimals={market.loan.decimals} />
            )}
          </div>
        )}
      </div>
      <ActionSlot
        runner={runner}
        button={
          <ActionButton chainId={ctx.chainId} label={label} disabledReason={disabledReason} running={runner.running} onClick={submit} className="h-12 text-[15px]" />
        }
      />
      <div className={SLOT.preview}>
        <PreviewColumn
          snap={snap}
          chart={{
            leverage: shown,
            liqPrice: liq,
            equityUsd: usd(after ? after.equity : metrics.equity),
            ghost: live === "none" ? undefined : current,
          }}
          before={{ metrics, debt: position.debt }}
          after={p ? { metrics: p.preview.metrics, debt: p.preview.debt } : null}
          swapCost={p ? p.preview.swapCost : null}
          skateFee={(live === "down" ? exitFees : fees).tradeFeeBps > 0 ? (p ? (p.preview.skateFee ?? 0n) : null) : undefined}
          trims={trims}
          dim={!!p && !ready}
          onShare={onShare}
        />
      </div>
    </>
  );
}

/* ---------- Add ---------- */

function AmountField({
  symbol,
  value,
  onChange,
  balance,
  decimals,
  usdText,
  error,
}: {
  symbol: string;
  value: string;
  onChange: (v: string) => void;
  balance: bigint | undefined;
  decimals: number;
  usdText: string;
  error: string | null;
}) {
  const id = useId();
  return (
    <div className={cn("rounded-tile bg-raised p-4 transition-shadow focus-within:ring-1 focus-within:ring-line-strong", error && "ring-1 ring-down/40 focus-within:ring-down/60")}>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="text-[13px] font-medium text-ink-2">
          Add {symbol}
        </label>
        {balance !== undefined && (
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-ink-3">
            <Wallet width={13} height={13} aria-hidden />
            <span className="num truncate">
              <span className="sr-only">Balance </span>
              {fmtToken(balance, decimals)}
            </span>
            <button
              type="button"
              aria-label={`Use your whole ${symbol} balance`}
              className="ml-0.5 h-6 rounded-md bg-chip px-2 text-[11px] font-semibold text-ink transition-colors hover:bg-ink/15"
              onClick={() => onChange(fmtToken(balance, decimals, decimals).replace(/,/g, ""))}
            >
              Max
            </button>
          </div>
        )}
      </div>
      <div className="mt-1.5 flex items-baseline gap-2">
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          placeholder="0"
          value={value}
          aria-invalid={!!error || undefined}
          aria-describedby={`${id}-sub`}
          onChange={(e) => {
            const v = cleanDecimal(e.target.value);
            if (v !== "" || e.target.value.trim() === "") onChange(v);
          }}
          className={cn("num w-full min-w-0 bg-transparent text-[28px] font-semibold outline-none placeholder:text-ink-3", error && "text-down")}
        />
        <span className="shrink-0 text-sm font-semibold text-ink-2">{symbol}</span>
      </div>
      <p id={`${id}-sub`} className={cn("num mt-1 text-xs font-medium", error ? "text-down" : "text-ink-3")}>
        {error ?? usdText}
      </p>
    </div>
  );
}

export function AddTab({ view, metrics, trims, onBusy, onShare }: TabProps) {
  const { market, snap, position } = view;
  const usd = usdIn(market.loan.decimals);
  const ctx = useActionContext(view);
  const closures = useSessionCalendar().data?.closures;
  const fees = feeOptions(view);
  const { tradeFeeBps } = fees;
  const limits = leverageLimits(market.params.lltv);
  const dec = market.collateral.decimals;
  const sym = market.symbol;
  const [amount, setAmount] = useState("");
  // With no debt there's nothing to keep: adding just deposits.
  const [mode, setMode] = useState<"keep" | "lower">(() => (metrics.leverage > 1.01 ? "keep" : "lower"));
  const [title, setTitle] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const keepLev = Math.min(metrics.leverage, limits.recommendedMax);
  const runner = useTxRunner(ctx.refresh);
  useReportBusy(runner.running, onBusy);

  const raw = useMemo(() => {
    try {
      return amount && Number(amount) > 0 ? parseUnits(amount, dec) : 0n;
    } catch {
      return 0n;
    }
  }, [amount, dec]);
  const key = `${raw}:${mode}`;
  const settled = useDebounced(key, 300);
  const [settledRaw, settledMode] = settled.split(":") as [string, "keep" | "lower"];

  const plan = useQuery({
    queryKey: ["plan-add", ctx.chainId, view.key, settled, snap.timestamp.toString(), position.borrowShares.toString(), position.collateral.toString()],
    enabled: BigInt(settledRaw) > 0n && (settledMode === "lower" || !!ctx.quoter),
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => {
      const add = BigInt(settledRaw);
      const tag = tagOf(settled, position);
      if (settledMode === "keep") {
        const fp = await planIncrease({
          snap,
          position,
          addCollateral: add,
          targetLeverage: keepLev,
          ...increaseOptions(snap, closures),
          ...fees,
          quoter: ctx.quoter!,
        });
        return { tag, preview: fp.preview, borrowAssets: fp.args.borrowAssets };
      }
      const collateral = position.collateral + add;
      const debt = position.debt;
      return {
        tag,
        // Adding collateral alone is free of skate9's fee.
        preview: { collateral, debt, swapCost: 0n, skateFee: 0n, metrics: positionMetrics(market, { collateral, debt }, snap.oraclePrice) },
      };
    },
  });
  const p = raw > 0n ? plan.data : undefined;
  const ready = !!p && settled === key && p.tag === tagOf(key, position);
  const erred = plan.isError && settled === key && raw > 0n;

  const balance = ctx.wallet?.collateralBalance;
  const allowance = ctx.wallet?.collateralAllowance;
  const overBalance = balance !== undefined && raw > balance;
  const label = mode === "keep" ? `Add and keep ${fmtLev(keepLev)}` : `Add ${sym}`;
  const disabledReason =
    raw === 0n
      ? "Enter an amount"
      : overBalance
        ? `Not enough ${sym}`
        : !ready
          ? erred
            ? "Can't add this amount"
            : "Calculating…"
          : !ctx.wallet || !ctx.mine
            ? "Loading wallet…"
            : null;

  const submit = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet || !ctx.quoter || !ctx.address || !ctx.mine || !canAdd(view)) return;
    const user = ctx.address;
    const keep = mode === "keep";
    const amt = raw;
    // What the user approved: the build refuses a higher fee or a plan that moved (A:F-03, B:L-13).
    const shown: ShownAdd | null =
      ready && p.borrowAssets !== undefined ? { feeBps: tradeFeeBps, borrowAssets: p.borrowAssets, leverage: p.preview.metrics.leverage } : null;
    if (keep && !shown) return;
    setTitle(label);
    setResult(null);
    void runner
      .run({
        deployment: ctx.deployment,
        chainId: ctx.chainId,
        user,
        client: ctx.client,
        approve:
          allowance !== undefined && allowance < amt
            ? { token: market.collateral.address, symbol: sym, amount: amt, unlimited: false, spender: spenderFor(ctx.deployment, ctx.holder) }
            : undefined,
        // A plain deposit doesn't touch the user's Morpho position on their behalf, so it needs no authorization.
        authorizeNonce: authorizeNonceFor(ctx.holder, ctx.wallet, keep),
        submitLabel: keep ? `Add ${sym} at ${fmtLev(keepLev)}` : `Add ${sym}`,
        errorContext: { symbol: sym },
        build: async (authorization) => {
          if (!keep) return supplyTx(ctx.deployment!, market, ctx.holder, amt);
          const f = await freshState(ctx);
          const fp = await planShownIncrease(shown!, {
            ...f,
            addCollateral: amt,
            targetLeverage: keepLev,
            ...increaseOptions(snap, closures),
            quoter: ctx.quoter!,
          });
          return openTx(ctx.deployment!, market, ctx.holder, fp, authorization);
        },
      })
      .then((hash) => {
        if (!hash) return;
        setResult(`${fmtToken(amt, dec)} ${sym} added.`);
        setAmount("");
      });
  };

  const after = p?.preview.metrics;
  return (
    <>
      <div className={SLOT.controls}>
        {runner.steps ? (
          <TxView steps={runner.steps} chainId={ctx.chainId} symbol={sym} title={title} result={result} />
        ) : (
          <div className="flex flex-col gap-3">
            <AmountField
              symbol={sym}
              value={amount}
              onChange={setAmount}
              balance={balance}
              decimals={dec}
              usdText={fmtUsd(toHuman(raw, dec) * snap.priceUsd, { cents: true })}
              error={overBalance ? "More than your balance" : null}
            />
            <Segmented
              label="With the new collateral"
              value={mode}
              onChange={setMode}
              tone="soft"
              size="sm"
              stretch
              options={[
                { value: "keep", label: `Keep ${fmtLev(keepLev)}`, disabled: metrics.leverage <= 1.01 },
                { value: "lower", label: "Lower leverage" },
              ]}
            />
            <p className="text-xs leading-snug text-ink-3">
              {mode === "keep" ? `Borrows more to stay at ${fmtLev(keepLev)}.` : "Debt stays the same, so risk drops."}
            </p>
            {erred && <ErrorLine>{friendlyError(plan.error, { symbol: sym })}</ErrorLine>}
          </div>
        )}
      </div>
      <ActionSlot
        runner={runner}
        button={
          <ActionButton chainId={ctx.chainId} label={label} disabledReason={disabledReason} running={runner.running} onClick={submit} className="h-12 text-[15px]" />
        }
      />
      <div className={SLOT.preview}>
        <PreviewColumn
          snap={snap}
          chart={{
            leverage: after ? after.leverage : metrics.leverage,
            liqPrice: after ? after.liquidationPrice : metrics.liquidationPrice,
            equityUsd: usd(after ? after.equity : metrics.equity),
            ghost: after ? metrics.leverage : undefined,
          }}
          before={{ metrics, debt: position.debt }}
          after={p ? { metrics: p.preview.metrics, debt: p.preview.debt } : null}
          swapCost={p ? p.preview.swapCost : null}
          skateFee={tradeFeeBps > 0 ? (p ? (p.preview.skateFee ?? 0n) : null) : undefined}
          trims={trims}
          dim={!!p && !ready}
          onShare={onShare}
        />
      </div>
    </>
  );
}

/* ---------- Close ---------- */

function SummaryRow({ k, v, big }: { k: string; v: ReactNode; big?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-sm font-medium text-ink-2">{k}</dt>
      <dd className={cn("num text-right font-semibold", big ? "text-base" : "text-sm")}>{v}</dd>
    </div>
  );
}

type CloseWith = "swap" | "wallet";

export function CloseTab({ view, metrics, trims, onBusy, onShare, onClosed }: TabProps & { onClosed: (hash: Hash, chainId: number) => void }) {
  const { market, snap, position } = view;
  const ctx = useActionContext(view);
  // A close carries no fee cap: it's sized for a rise that lands before its deadline (B:L-14).
  const schedule = useHolderFeeSchedule(view);
  const tradeFeeBps = exitFeeBps(view.tradeFeeBps ?? 0, schedule.data, snap.timestamp);
  const fees = feeOptions(view, tradeFeeBps);
  const sym = market.symbol;
  const loanSym = market.loan.symbol;
  const loanDec = market.loan.decimals;
  const usd = usdIn(loanDec);
  // Swap sells collateral to repay; My USDG (or USDC) repays from the wallet and never touches the pool.
  const [method, setMethod] = useState<CloseWith>("swap");
  const [receive, setReceive] = useState<"collateral" | "loan">("collateral");
  // A sale the default limit refuses can opt into the widest one (B:L-12).
  const [wide, setWide] = useState(false);
  const [title, setTitle] = useState(`Close ${sym} position`);
  const [result, setResult] = useState<string | null>("Closed.");
  const runner = useTxRunner(ctx.refresh);
  useReportBusy(runner.running, onBusy);

  const choice = `${receive}:${wide}`;
  const plan = useQuery({
    queryKey: ["plan-close", ctx.chainId, view.key, choice, tradeFeeBps, snap.timestamp.toString(), position.borrowShares.toString(), position.collateral.toString()],
    enabled: method === "swap" && !!ctx.quoter,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => ({
      tag: tagOf(choice, position),
      ...(await planClose({ snap, position, receive, ...fees, ...wideExit(wide), quoter: ctx.quoter! })),
    }),
  });
  const p = plan.data;
  const ready = !!p && p.tag === tagOf(choice, position);
  const refused = method === "swap" && plan.isError && plan.error instanceof PriceDeviationError;

  // No swap, so no quote: the repay plan is exact from the snapshot. (Null for the moment a landed close leaves the
  // position empty before its row goes.)
  const repay = useMemo(
    () => (hasPosition(position) ? planRepayClose({ snap, position, ...feeOptions(view, tradeFeeBps) }) : null),
    [snap, position, view, tradeFeeBps],
  );
  const pull = repay?.args.pull ?? 0n;
  const usdgBalance = ctx.wallet?.loanBalance;
  const short = usdgBalance !== undefined && usdgBalance < pull;
  // Past the widest limit nothing sells through the account: take collateral out with no sale, sell it anywhere, and
  // repay what the wallet holds, again (B:M-2).
  const withdrawal = useMemo(
    () => (refused && wide ? exitWithdraw(snap, position, feeOptions(view, tradeFeeBps), view.heldTrims) : null),
    [refused, wide, snap, position, view, tradeFeeBps],
  );
  const part = short && usdgBalance ? partialRepay(snap, position, usdgBalance) : null;

  const receiveText = (() => {
    // A placeholder plan for the other choice would give a nonsense amount.
    if (!p || !p.tag.startsWith(`${receive}:`)) return "—";
    if (receive === "collateral") {
      // What isn't sold comes back, less skate9's fee on it in the asset.
      const rest = position.collateral - p.args.collateralToSell;
      const left = rest - tradeFee(rest, tradeFeeBps);
      return `≈ ${fmtAmount(left > 0n ? left : 0n, market.collateral.decimals)} ${sym}`;
    }
    // Everything is sold: what comes back is the expected fill less the debt and skate9's fee.
    const out = collateralValue(position.collateral, snap.oraclePrice) - p.preview.swapCost - position.debt - (p.preview.skateFee ?? 0n);
    return `≈ ${fmtUsdg(out > 0n ? out : 0n, loanSym, loanDec)}`;
  })();

  /** Take collateral out with no sale: one round of the exit for when the pool sits too far under the oracle. */
  const withdraw = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet || !ctx.address || !ctx.mine || !withdrawal) return;
    const d = ctx.deployment;
    const sent = (amount: bigint) => `${fmtAmount(amount, market.collateral.decimals)} ${sym} sent to your wallet.`;
    setTitle(`Withdraw ${sym}`);
    setResult(sent(withdrawal.returned));
    void runner.run({
      deployment: d,
      chainId: ctx.chainId,
      user: ctx.address,
      client: ctx.client,
      authorizeNonce: authorizeNonceFor(ctx.holder, ctx.wallet, true),
      submitLabel: `Withdraw ${sym}`,
      errorContext: { symbol: sym, exit: true },
      build: async (authorization) => {
        const f = await freshState(ctx, { exit: true });
        const fp = exitWithdraw(f.snap, f.position, f, ctx.view.heldTrims);
        if (!fp) throw new Error("Nothing to withdraw now.");
        // Sized on the fresh read, which can differ from the preview's: say what this one sends.
        setResult(sent(fp.returned));
        return repayTx(d, market, ctx.holder, fp.args, authorization);
      },
    });
  };

  /** Repay what the wallet holds, keeping the collateral: the other half of a no-sale round. */
  const repayPart = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet || !ctx.address || !ctx.mine || !part) return;
    const d = ctx.deployment;
    const w = ctx.wallet;
    const amt = part.args.pull;
    setTitle(`Repay ${fmtUsdg(amt, loanSym, loanDec)}`);
    setResult("Repaid.");
    void runner.run({
      deployment: d,
      chainId: ctx.chainId,
      user: ctx.address,
      client: ctx.client,
      approve:
        w.loanAllowance < amt ? { token: market.loan.address, symbol: loanSym, amount: amt, unlimited: false, spender: spenderFor(d, ctx.holder) } : undefined,
      authorizeNonce: authorizeNonceFor(ctx.holder, w, false),
      submitLabel: `Repay ${fmtUsdg(amt, loanSym, loanDec)}`,
      errorContext: { symbol: sym, exit: true },
      build: async (authorization) => {
        const f = await freshState(ctx);
        const fp = partialRepay(f.snap, f.position, amt);
        if (!fp) throw new Error("No debt to repay.");
        return repayTx(d, market, ctx.holder, fp.args, authorization);
      },
    });
  };

  const submit = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet || !ctx.address || !ctx.mine) return;
    if (method === "swap" ? !ctx.quoter : !repay) return;
    setTitle(`Close ${sym} position`);
    setResult("Closed.");
    const user = ctx.address;
    const r = receive;
    const wd = wide;
    const w = ctx.wallet;
    const d = ctx.deployment;
    // Taking collateral out of a wallet-held position (a swap close always does) needs the adapter's Morpho
    // authorization; repaying doesn't, and account-held positions never do.
    const authorize = method === "swap" || (repay?.args.withdrawCollateral ?? 0n) > 0n;
    // The repay pulls at most what's approved: the 5 bps buffer covers days of interest, so the preview's amount is enough.
    const approved = w.loanAllowance >= pull ? w.loanAllowance : pull;
    void runner
      .run({
        deployment: ctx.deployment,
        chainId: ctx.chainId,
        user,
        client: ctx.client,
        approve:
          method === "wallet" && pull > 0n && w.loanAllowance < pull
            ? { token: market.loan.address, symbol: loanSym, amount: pull, unlimited: false, spender: spenderFor(d, ctx.holder) }
            : undefined,
        authorizeNonce: authorizeNonceFor(ctx.holder, w, authorize),
        // Selling it all through the account settles whatever UniversalRouter holds of the collateral too: anything
        // parked there goes to the wallet first (2026-10-29 final F-02).
        sweep: method === "swap" && r === "loan" ? sweepFirst(ctx.client, d, market, ctx.holder, user) : undefined,
        submitLabel: `Close ${sym} position`,
        errorContext: { symbol: sym, exit: true },
        build: async (authorization) => {
          const f = await freshState(ctx, { exit: true });
          if (method === "wallet") {
            const fp = planRepayClose(f);
            return repayTx(d, market, ctx.holder, { ...fp.args, pull: fp.args.pull > approved ? approved : fp.args.pull }, authorization);
          }
          const fp = await planClose({ ...f, receive: r, ...wideExit(wd), quoter: ctx.quoter! });
          return reduceTx(d, market, ctx.holder, fp, authorization);
        },
      })
      .then((hash) => hash && onClosed(hash, ctx.chainId));
  };

  const disabledReason =
    method === "wallet"
      ? !ctx.wallet || !ctx.mine
        ? "Loading wallet…"
        : short
          ? `Not enough ${loanSym}`
          : null
      : !ready
        ? plan.isError
          ? "Can't close right now"
          : "Calculating…"
        : !ctx.wallet || !ctx.mine
          ? "Loading wallet…"
          : null;

  return (
    <>
      <div className={SLOT.controls}>
        {runner.steps ? (
          <TxView steps={runner.steps} chainId={ctx.chainId} symbol={sym} title={title} result={result} />
        ) : (
          <div className="flex flex-col gap-3.5">
            <div className="flex items-center justify-between gap-3 pt-1.5">
              <span className="text-sm font-medium text-ink-2">Close with</span>
              <Segmented
                label="Close with"
                value={method}
                onChange={setMethod}
                tone="soft"
                size="sm"
                options={[
                  { value: "swap", label: "Swap" },
                  { value: "wallet", label: `My ${loanSym}` },
                ]}
              />
            </div>
            <AnimatePresence initial={false} mode="popLayout">
              <m.div
                key={method}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                className="flex flex-col gap-3.5"
              >
                {method === "swap" ? (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm font-medium text-ink-2">Receive</span>
                      <Segmented
                        label="Receive"
                        value={receive}
                        onChange={setReceive}
                        tone="soft"
                        size="sm"
                        options={[
                          { value: "collateral", label: sym },
                          { value: "loan", label: loanSym },
                        ]}
                      />
                    </div>
                    <dl
                      className={cn("flex flex-col gap-3 rounded-2xl border border-line px-4 py-3.5 transition-opacity", p && !ready && "opacity-55")}
                      aria-busy={(p && !ready) || undefined}
                    >
                      <SummaryRow k="You receive" v={receiveText} big />
                      <SummaryRow k="Debt repaid" v={fmtUsdg(position.debt, loanSym, loanDec)} />
                      <SummaryRow k="Swap cost" v={p ? fmtUsd(usd(p.preview.swapCost > 0n ? p.preview.swapCost : 0n), { cents: true }) : "—"} />
                      {tradeFeeBps > 0 && <SummaryRow k="skate9 fee" v={p && ready ? fmtUsd(usd(p.preview.skateFee ?? 0n), { cents: true }) : "—"} />}
                    </dl>
                    {plan.isError && <ErrorLine>{friendlyError(plan.error, { symbol: sym, exit: true })}</ErrorLine>}
                    {(refused || wide) && <WideLimit wide={wide} onWide={setWide} worst={ready && p ? p.preview.worstCaseSwapCost : null} decimals={loanDec} />}
                    {withdrawal && (
                      <div className="flex flex-col gap-2 rounded-2xl bg-raised px-3.5 py-3">
                        <p className="text-[13px] font-semibold">Too far under the oracle to sell here</p>
                        <p className="text-xs leading-snug text-ink-3">Take some {sym} out with no sale. Sell it anywhere, then repay with My {loanSym}.</p>
                        <Button size="sm" className="self-start" onClick={withdraw} disabled={!ctx.wallet || !ctx.mine}>
                          Withdraw {fmtAmount(withdrawal.returned, market.collateral.decimals)} {sym}
                        </Button>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <dl className="flex flex-col gap-3 rounded-2xl border border-line px-4 py-3.5">
                      <SummaryRow k="You pay" v={fmtUsdg(pull, loanSym, loanDec)} big />
                      <SummaryRow k="You receive" v={`${fmtAmount(repay?.returned ?? 0n, market.collateral.decimals)} ${sym}`} />
                      {tradeFeeBps > 0 && repay && (
                        <SummaryRow k="skate9 fee" v={`${fmtAmount(position.collateral - repay.returned, market.collateral.decimals)} ${sym}`} />
                      )}
                      <SummaryRow
                        k="In wallet"
                        v={<span className={short ? "text-down" : undefined}>{usdgBalance === undefined ? "—" : fmtUsdg(usdgBalance, loanSym, loanDec)}</span>}
                      />
                    </dl>
                    {short ? (
                      <>
                        <p className="flex items-center justify-between gap-3 text-[13px] leading-snug font-medium">
                          <span role="alert" className="text-down">
                            Not enough {loanSym} to repay
                          </span>
                          <Link to="/faucet" className="inline-flex shrink-0 items-center gap-1 font-semibold text-ink hover:underline">
                            Get {loanSym}
                            <ArrowRight width={14} height={14} aria-hidden className="text-ink-2" />
                          </Link>
                        </p>
                        {part && (
                          <Button variant="secondary" size="sm" className="self-start" onClick={repayPart} disabled={!ctx.mine}>
                            Repay {fmtUsdg(part.args.pull, loanSym, loanDec)} now
                          </Button>
                        )}
                      </>
                    ) : (
                      <p className="text-xs leading-snug text-ink-3">No swap. Leftover {loanSym} comes back.</p>
                    )}
                  </>
                )}
              </m.div>
            </AnimatePresence>
          </div>
        )}
      </div>
      <ActionSlot
        runner={runner}
        button={
          <ActionButton
            chainId={ctx.chainId}
            variant="danger"
            label="Close position"
            disabledReason={disabledReason}
            running={runner.running}
            onClick={submit}
            className="h-12 text-[15px]"
          />
        }
      />
      <div className={SLOT.preview}>
        <PreviewColumn
          snap={snap}
          chart={{ leverage: metrics.leverage, liqPrice: metrics.liquidationPrice, equityUsd: usd(metrics.equity) }}
          before={{ metrics, debt: position.debt }}
          after={method === "wallet" ? (repay && { metrics: repay.preview.metrics, debt: 0n }) : p ? { metrics: p.preview.metrics, debt: p.preview.debt } : null}
          swapCost={method === "wallet" ? 0n : p ? p.preview.swapCost : null}
          skateFee={tradeFeeBps > 0 ? (method === "wallet" ? (repay?.preview.skateFee ?? 0n) : p ? (p.preview.skateFee ?? 0n) : null) : undefined}
          trims={trims}
          dim={method === "swap" && !!p && !ready}
          onShare={onShare}
        />
      </div>
    </>
  );
}
