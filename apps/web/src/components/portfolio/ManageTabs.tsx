import {
  collateralValue,
  leverageLimits,
  planClose,
  planDecrease,
  planIncrease,
  planRepayClose,
  positionMetrics,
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
import { authorizeNonceFor, openTx, planShownIncrease, reduceTx, repayTx, spenderFor, supplyTx, type ShownAdd } from "../../lib/positionTx";
import { canAdd, feeOptions, hasPosition, increaseOptions, isYieldMarket, priceDigits, type PositionView } from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";
import { useDebounced } from "../../lib/useDebounced";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { ActionButton, Button, Segmented } from "../ui";
import { freshState, round2, SLOT, TxView, useActionContext } from "./actions";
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

const usd = (raw: bigint) => toHuman(raw, 6);
const tagOf = (key: string, p: { collateral: bigint; borrowShares: bigint }) => `${key}:${p.collateral}:${p.borrowShares}`;

/** The panel's right half: the payoff for a long, the net APY for a yield loop. */
function PreviewColumn(props: PreviewProps) {
  return isYieldMarket(props.snap.market.symbol) ? <NetApyColumn {...props} /> : <PayoffColumn {...props} />;
}

/** Liquidation price for leverage L at the same equity, before the plan lands: P·(1 − 1/L) / LLTV. */
const estimateLiq = (price: number, L: number, lltv: number) => (L <= 1 ? null : (price * (1 - 1 / L)) / lltv);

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
  const ctx = useActionContext(view);
  const fees = feeOptions(view);
  const { tradeFeeBps } = fees;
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

  const plan = useQuery({
    queryKey: ["plan-adjust", ctx.chainId, market.symbol, settled, snap.timestamp.toString(), position.borrowShares.toString(), position.collateral.toString()],
    enabled: direction !== "none" && !!ctx.quoter && (direction === "down" || grows),
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => {
      const tag = tagOf(String(settled), position);
      if (direction === "up")
        return { tag, ...(await planIncrease({ snap, position, targetLeverage: settled, ...increaseOptions(snap), ...fees, quoter: ctx.quoter! })) };
      return { tag, ...(await planDecrease({ snap, position, targetLeverage: settled, ...fees, quoter: ctx.quoter! })) };
    },
  });
  const p = live !== "none" ? plan.data : undefined;
  const ready = !!p && settled === target && p.tag === tagOf(String(target), position);
  const erred = plan.isError && settled === target && live !== "none";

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
          const f = await freshState(ctx);
          if (up) {
            const fp = await planShownIncrease(shown!, {
              ...f,
              targetLeverage: t,
              ...increaseOptions(snap),
              quoter: ctx.quoter!,
            });
            return openTx(ctx.deployment!, market, ctx.holder, fp, authorization);
          }
          const fp = await planDecrease({ ...f, targetLeverage: t, quoter: ctx.quoter! });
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
          skateFee={tradeFeeBps > 0 ? (p ? (p.preview.skateFee ?? 0n) : null) : undefined}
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
  const ctx = useActionContext(view);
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
    queryKey: ["plan-add", ctx.chainId, sym, settled, snap.timestamp.toString(), position.borrowShares.toString(), position.collateral.toString()],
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
          ...increaseOptions(snap),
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
            ...increaseOptions(snap),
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
  const fees = feeOptions(view);
  const { tradeFeeBps } = fees;
  const sym = market.symbol;
  // Swap sells collateral to repay; My USDG repays from the wallet and never touches the pool.
  const [method, setMethod] = useState<CloseWith>("swap");
  const [receive, setReceive] = useState<"collateral" | "loan">("collateral");
  const runner = useTxRunner(ctx.refresh);
  useReportBusy(runner.running, onBusy);

  const plan = useQuery({
    queryKey: ["plan-close", ctx.chainId, sym, receive, snap.timestamp.toString(), position.borrowShares.toString(), position.collateral.toString()],
    enabled: method === "swap" && !!ctx.quoter,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => ({
      tag: tagOf(receive, position),
      ...(await planClose({ snap, position, receive, ...fees, quoter: ctx.quoter! })),
    }),
  });
  const p = plan.data;
  const ready = !!p && p.tag === tagOf(receive, position);

  // No swap, so no quote: the repay plan is exact from the snapshot. (Null for the moment a landed close leaves the
  // position empty before its row goes.)
  const repay = useMemo(
    () => (hasPosition(position) ? planRepayClose({ snap, position, ...feeOptions(view) }) : null),
    [snap, position, view],
  );
  const pull = repay?.args.pull ?? 0n;
  const usdgBalance = ctx.wallet?.loanBalance;
  const short = usdgBalance !== undefined && usdgBalance < pull;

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
    return `≈ ${fmtUsdg(out > 0n ? out : 0n)}`;
  })();

  const submit = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet || !ctx.address || !ctx.mine) return;
    if (method === "swap" ? !ctx.quoter : !repay) return;
    const user = ctx.address;
    const r = receive;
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
            ? { token: market.loan.address, symbol: "USDG", amount: pull, unlimited: false, spender: spenderFor(d, ctx.holder) }
            : undefined,
        authorizeNonce: authorizeNonceFor(ctx.holder, w, authorize),
        submitLabel: `Close ${sym} position`,
        errorContext: { symbol: sym, exit: true },
        build: async (authorization) => {
          const f = await freshState(ctx);
          if (method === "wallet") {
            const fp = planRepayClose(f);
            return repayTx(d, market, ctx.holder, { ...fp.args, pull: fp.args.pull > approved ? approved : fp.args.pull }, authorization);
          }
          const fp = await planClose({ ...f, receive: r, quoter: ctx.quoter! });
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
          ? "Not enough USDG"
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
          <TxView steps={runner.steps} chainId={ctx.chainId} symbol={sym} title={`Close ${sym} position`} result="Closed." />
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
                  { value: "wallet", label: "My USDG" },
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
                          { value: "loan", label: "USDG" },
                        ]}
                      />
                    </div>
                    <dl
                      className={cn("flex flex-col gap-3 rounded-2xl border border-line px-4 py-3.5 transition-opacity", p && !ready && "opacity-55")}
                      aria-busy={(p && !ready) || undefined}
                    >
                      <SummaryRow k="You receive" v={receiveText} big />
                      <SummaryRow k="Debt repaid" v={fmtUsdg(position.debt)} />
                      <SummaryRow k="Swap cost" v={p ? fmtUsd(usd(p.preview.swapCost > 0n ? p.preview.swapCost : 0n), { cents: true }) : "—"} />
                      {tradeFeeBps > 0 && <SummaryRow k="skate9 fee" v={p && ready ? fmtUsd(usd(p.preview.skateFee ?? 0n), { cents: true }) : "—"} />}
                    </dl>
                    {plan.isError && <ErrorLine>{friendlyError(plan.error, { symbol: sym, exit: true })}</ErrorLine>}
                  </>
                ) : (
                  <>
                    <dl className="flex flex-col gap-3 rounded-2xl border border-line px-4 py-3.5">
                      <SummaryRow k="You pay" v={fmtUsdg(pull)} big />
                      <SummaryRow k="You receive" v={`${fmtAmount(repay?.returned ?? 0n, market.collateral.decimals)} ${sym}`} />
                      {tradeFeeBps > 0 && repay && (
                        <SummaryRow k="skate9 fee" v={`${fmtAmount(position.collateral - repay.returned, market.collateral.decimals)} ${sym}`} />
                      )}
                      <SummaryRow
                        k="In wallet"
                        v={<span className={short ? "text-down" : undefined}>{usdgBalance === undefined ? "—" : fmtUsdg(usdgBalance)}</span>}
                      />
                    </dl>
                    {short ? (
                      <p className="flex items-center justify-between gap-3 text-[13px] leading-snug font-medium">
                        <span role="alert" className="text-down">
                          Not enough USDG to repay
                        </span>
                        <Link to="/faucet" className="inline-flex shrink-0 items-center gap-1 font-semibold text-ink hover:underline">
                          Get USDG
                          <ArrowRight width={14} height={14} aria-hidden className="text-ink-2" />
                        </Link>
                      </p>
                    ) : (
                      <p className="text-xs leading-snug text-ink-3">No swap. Leftover USDG comes back.</p>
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
