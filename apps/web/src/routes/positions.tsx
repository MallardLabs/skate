import {
  buildDeleverageBundle,
  buildOpenBundle,
  leverageLimits,
  planClose,
  planDecrease,
  planIncrease,
  positionMetrics,
  readMarketSnapshot,
  readPosition,
  toHuman,
  type Call,
  type MarketSnapshot,
  type PositionMetrics,
  type SkateMarket,
  type UserPosition,
} from "@skate/sdk";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useId, useMemo, useState } from "react";
import { parseUnits, type Address, type Hash } from "viem";
import { AmountInput } from "../components/AmountInput";
import { ConnectPrompt, NetworkGate, StaleBanner } from "../components/gates";
import { HealthMeter } from "../components/HealthMeter";
import { LeverageSlider } from "../components/LeverageSlider";
import { ActionButton, PlanPreview } from "../components/Preview";
import { TxStepper } from "../components/TxStepper";
import { AssetMark, buttonClass, ExternalLink, MarketStatus, Notice, Panel, Segmented, Skeleton, Stat } from "../components/ui";
import { buildSupplyCollateralBundle } from "../lib/bundles";
import { cn } from "../lib/cn";
import { snapBorrowApr } from "../lib/compare";
import { friendlyError } from "../lib/errors";
import { fmtLev, fmtPct, fmtPrice, fmtToken, fmtUsd, shortHash } from "../lib/format";
import {
  hasPosition,
  MARKET_META,
  sortMarkets,
  useNetwork,
  usePositions,
  useQuoter,
  useRefreshSkate,
  useSkateClient,
  useWalletState,
  type PositionView,
} from "../lib/skate";
import { useBundleRunner, type BundleJob } from "../lib/tx";
import { useDebounced } from "../lib/useDebounced";
import { explorerTxUrl } from "../lib/wagmi";
import { useTitle } from "../lib/useTitle";

export const Route = createFileRoute("/positions")({ component: Positions });

type Closed = { symbol: string; hash?: Hash; chainId: number };

function Positions() {
  useTitle("Positions");
  const { status, isConnected } = useNetwork();
  const positions = usePositions();
  const [closed, setClosed] = useState<Closed | null>(null);
  const open = positions.data ? sortMarkets(positions.data.map((p) => ({ ...p, symbol: p.market.symbol }))).filter((p) => hasPosition(p.position)) : null;

  return (
    <div>
      <h1 className="display text-4xl sm:text-5xl">Positions</h1>
      <p className="mt-2 text-ink-2">Your leveraged longs across every Skate market.</p>

      {closed && (
        <Notice
          className="mt-6"
          tone="info"
          title={`Your ${closed.symbol} position is closed`}
          action={
            closed.hash && explorerTxUrl(closed.chainId, closed.hash) ? (
              <ExternalLink href={explorerTxUrl(closed.chainId, closed.hash)!}>View transaction</ExternalLink>
            ) : closed.hash ? (
              <span className="num text-xs text-ink-3">Tx {shortHash(closed.hash)}</span>
            ) : undefined
          }
        >
          The debt is repaid and the proceeds are in your wallet.
        </Notice>
      )}

      <div className="mt-8">
        {!isConnected ? (
          <ConnectPrompt
            title="Connect a wallet to see your positions"
            body="Skate reads your Morpho Blue positions directly from the chain. Nothing is stored anywhere else."
          />
        ) : status.kind !== "ok" ? (
          <NetworkGate status={status} />
        ) : positions.isError ? (
          <Notice tone="danger" title="Couldn't read your positions">
            The RPC didn't answer. It retries automatically.
          </Notice>
        ) : !open ? (
          <div className="space-y-4">
            {[0, 1].map((i) => (
              <Panel key={i} className="p-6">
                <div className="flex items-center gap-3">
                  <Skeleton className="size-10 rounded-full" />
                  <Skeleton className="h-5 w-32" />
                </div>
                <Skeleton className="mt-5 h-2.5 w-full" />
                <div className="mt-5 grid grid-cols-3 gap-4">
                  <Skeleton className="h-9" />
                  <Skeleton className="h-9" />
                  <Skeleton className="h-9" />
                </div>
              </Panel>
            ))}
          </div>
        ) : open.length === 0 ? (
          <Panel className="flex flex-col items-start gap-4 p-6 sm:p-8">
            <h2 className="text-lg font-semibold wide">No open positions</h2>
            <p className="max-w-[56ch] text-sm text-ink-2 text-pretty">
              Open a leveraged long on NVDA, cbBTC or MSTR. It takes one transaction, and you can adjust or close it here
              anytime.
            </p>
            <Link to="/multiply/$symbol" params={{ symbol: "NVDA" }} className={buttonClass("primary")}>
              Open a leveraged long
            </Link>
          </Panel>
        ) : (
          <ul className="space-y-5">
            {open.map((p) => (
              <li key={p.market.symbol}>
                <PositionCard view={p} onClosed={(hash, chainId) => setClosed({ symbol: p.market.symbol, hash, chainId })} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

type Action = "adjust" | "add" | "close";

function PositionCard({ view, onClosed }: { view: PositionView; onClosed: (hash: Hash | undefined, chainId: number) => void }) {
  const { market, snap, position } = view;
  const meta = MARKET_META[market.symbol] ?? { name: market.symbol, kind: "crypto" as const };
  const met = positionMetrics(market, position, snap.oraclePrice);
  const [action, setAction] = useState<Action | null>(null);
  const panelId = useId();
  const collUsd = Number(met.collateralValue) / 1e6;
  const debtUsd = toHuman(position.debt, 6);
  const equityUsd = Number(met.equity) / 1e6;

  return (
    <Panel as="article" className="overflow-hidden" aria-label={`${market.symbol} position`}>
      <div className="grid gap-6 p-5 sm:p-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] lg:gap-10">
        <div>
          <div className="flex items-center gap-3">
            <AssetMark symbol={market.symbol} kind={meta.kind} />
            <div className="min-w-0">
              <h2 className="font-bold wide">{market.symbol}</h2>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-ink-3">
                <span className="num">{fmtPrice(snap.priceUsd)}</span>
                <MarketStatus stale={snap.priceStale} kind={meta.kind} />
              </div>
            </div>
          </div>
          <p className="mt-5 flex items-baseline gap-2">
            <span className="num text-5xl font-semibold">{fmtLev(met.leverage)}</span>
            <span className="text-sm text-ink-2">leverage</span>
          </p>
          <HealthMeter className="mt-4" distance={met.distanceToLiquidation} healthFactor={met.healthFactor} />
        </div>
        <dl className="grid grid-cols-2 content-start gap-x-5 gap-y-4 sm:grid-cols-3">
          <Stat label="Collateral" value={`${fmtToken(position.collateral, market.collateral.decimals)} ${market.symbol}`} sub={fmtUsd(collUsd)} />
          <Stat label="Debt" value={`${fmtToken(position.debt, 6, 2)} USDG`} sub={fmtUsd(debtUsd)} />
          <Stat label="Equity" value={fmtUsd(equityUsd)} sub="What you'd keep, before fees" />
          <Stat
            label="Liquidation price"
            value={fmtPrice(met.liquidationPrice)}
            sub={met.distanceToLiquidation === null ? "No debt" : `${fmtPct(met.distanceToLiquidation, 1)} below now`}
            tone={met.healthFactor < 1 ? "danger" : undefined}
          />
          <Stat label="Borrow APY" value={fmtPct(snap.borrowApy)} sub={`About ${fmtUsd(debtUsd * snapBorrowApr(snap))} a year`} />
          <Stat label="Health factor" value={Number.isFinite(met.healthFactor) ? met.healthFactor.toFixed(2) : "∞"} sub="Liquidatable below 1.00" />
        </dl>
      </div>

      <div className="grid grid-cols-3 gap-2 border-t border-line bg-ice/50 px-5 py-3 sm:flex sm:px-6" role="group" aria-label={`Manage ${market.symbol} position`}>
        {(
          [
            ["adjust", "Adjust leverage", "Leverage"],
            ["add", "Add collateral", "Add"],
            ["close", "Close", "Close"],
          ] as const
        ).map(([a, label, short]) => (
          <button
            key={a}
            type="button"
            aria-label={label}
            aria-expanded={action === a}
            aria-controls={panelId}
            onClick={() => setAction(action === a ? null : a)}
            className={cn(
              "h-9 rounded-control px-3.5 text-sm font-semibold",
              action === a ? "bg-ink text-ice" : "text-ink-2 hover:bg-sunk hover:text-ink",
            )}
          >
            <span className="sm:hidden">{short}</span>
            <span className="hidden sm:inline">{label}</span>
          </button>
        ))}
      </div>

      {action && (
        <div id={panelId} className="border-t border-line p-5 sm:p-6">
          <StaleBanner snap={snap} mode="manage" className="mb-5" />
          {action === "adjust" && <AdjustPanel key="adjust" market={market} snap={snap} position={position} metrics={met} />}
          {action === "add" && <AddPanel key="add" market={market} snap={snap} position={position} metrics={met} />}
          {action === "close" && <ClosePanel key="close" market={market} snap={snap} position={position} onClosed={onClosed} />}
        </div>
      )}
    </Panel>
  );
}

/* ---------- shared bits ---------- */

interface PanelProps {
  market: SkateMarket;
  snap: MarketSnapshot;
  position: UserPosition;
  metrics: PositionMetrics;
}

function useActionContext(market: SkateMarket) {
  const net = useNetwork();
  const client = useSkateClient(net.chainId);
  const wallet = useWalletState(market);
  const quoter = useQuoter();
  const refresh = useRefreshSkate();
  return { ...net, client, wallet, quoter, refresh };
}

const fresh = async (ctx: ReturnType<typeof useActionContext>, market: SkateMarket) => {
  const s = await readMarketSnapshot(ctx.client!, ctx.deployment!, market);
  const p = await readPosition(ctx.client!, ctx.deployment!, s, ctx.address as Address);
  return { snap: s, position: p };
};

function Runner({ runner, chainId, done }: { runner: ReturnType<typeof useBundleRunner>; chainId: number; done?: string | null }) {
  if (!runner.steps) return null;
  return (
    <div className="mt-4 rounded-control border border-line p-4">
      <TxStepper steps={runner.steps} chainId={chainId} />
      {done && (
        <p className="mt-4 border-t border-line pt-3 text-sm font-semibold" role="status">
          {done}
        </p>
      )}
    </div>
  );
}

/* ---------- Adjust leverage ---------- */

function AdjustPanel({ market, snap, position, metrics }: PanelProps) {
  const ctx = useActionContext(market);
  const limits = leverageLimits(market.params.lltv);
  const current = metrics.leverage;
  const [target, setTarget] = useState(() => Math.round(Math.min(Math.max(current, 1.1), limits.recommendedMax) * 100) / 100);
  const [done, setDone] = useState<string | null>(null);
  const runner = useBundleRunner(
    useCallback(() => {
      setDone(`Leverage set to ${fmtLev(target)}.`);
      void ctx.refresh();
    }, [target, ctx]),
  );
  const settled = useDebounced(target, 300);
  const direction = Math.abs(settled - current) < 0.01 ? "none" : settled > current ? "up" : "down";

  const plan = useQuery({
    queryKey: ["plan-adjust", ctx.chainId, market.symbol, settled, snap.timestamp.toString(), position.borrowShares.toString(), position.collateral.toString()],
    enabled: direction !== "none" && !!ctx.quoter,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () =>
      direction === "up"
        ? planIncrease({ snap, position, targetLeverage: settled, quoter: ctx.quoter! })
        : planDecrease({ snap, position, targetLeverage: settled, quoter: ctx.quoter! }),
  });
  const current_ = plan.data && !plan.isPlaceholderData && settled === target;
  const liveDirection = Math.abs(target - current) < 0.01 ? "none" : target > current ? "up" : "down";

  const disabledReason =
    liveDirection === "none"
      ? "Move the slider to change leverage"
      : !current_
        ? plan.isError
          ? "Can't adjust to this leverage"
          : "Calculating…"
        : direction === "up" && "borrowAssets" in plan.data!.args && plan.data!.args.borrowAssets > snap.liquidity
          ? "Not enough liquidity"
          : null;

  const submit = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet.data || !ctx.quoter || !ctx.address) return;
    setDone(null);
    const user = ctx.address as Address;
    const job: BundleJob = {
      deployment: ctx.deployment,
      chainId: ctx.chainId,
      user,
      client: ctx.client,
      authorizeNonce: ctx.wallet.data.adapterAuthorized ? undefined : ctx.wallet.data.morphoNonce,
      submitLabel: `${target > current ? "Increase" : "Reduce"} to ${fmtLev(target)}`,
      build: async (authorization): Promise<Call[]> => {
        const f = await fresh(ctx, market);
        const bctx = { deployment: ctx.deployment!, market, user };
        if (target > current) {
          const p = await planIncrease({ ...f, targetLeverage: target, quoter: ctx.quoter! });
          return buildOpenBundle(bctx, { ...p.args, authorization });
        }
        const p = await planDecrease({ ...f, targetLeverage: target, quoter: ctx.quoter! });
        return buildDeleverageBundle(bctx, { ...p.args, authorization });
      },
    };
    void runner.run(job);
  };

  return (
    <div className="grid gap-6 lg:grid-cols-2 lg:gap-10">
      <div>
        <LeverageSlider
          label="Target leverage"
          value={target}
          onChange={(v) => setTarget(Math.round(v * 100) / 100)}
          min={1.1}
          max={limits.recommendedMax}
          hardMax={limits.max}
          marker={{ value: current, label: `Current ${fmtLev(current)}` }}
          valueText={`${target.toFixed(2)} times, currently ${current.toFixed(2)} times`}
        />
        <p className="mt-3 text-sm text-ink-2 text-pretty">
          {liveDirection === "up"
            ? `Borrows more USDG and buys more ${market.symbol}.`
            : liveDirection === "down"
              ? `Sells some ${market.symbol} to repay part of the debt.`
              : `The marker shows your current ${fmtLev(current)}.`}
          {snap.priceStale && liveDirection === "up" && " Adding leverage while the market is closed isn't recommended."}
        </p>
        <div className="mt-5">
          <ActionButton
            chainId={ctx.chainId}
            label={`${liveDirection === "up" ? "Increase" : "Reduce"} to ${fmtLev(target)}`}
            disabledReason={disabledReason}
            running={runner.running}
            onClick={submit}
          />
          <Runner runner={runner} chainId={ctx.chainId} done={done} />
        </div>
      </div>
      <div>
        {plan.data && liveDirection !== "none" ? (
          <PlanPreview snap={snap} preview={plan.data.preview} before={metrics} dim={!current_} />
        ) : (
          <p className="rounded-control bg-sunk px-4 py-5 text-sm text-ink-2">Pick a new leverage to preview the result.</p>
        )}
        {plan.isError && liveDirection !== "none" && (
          <p className="mt-3 text-sm text-red" role="alert">
            {friendlyError(plan.error)}
          </p>
        )}
      </div>
    </div>
  );
}

/* ---------- Add collateral ---------- */

function AddPanel({ market, snap, position, metrics }: PanelProps) {
  const ctx = useActionContext(market);
  const limits = leverageLimits(market.params.lltv);
  const [amount, setAmount] = useState("");
  const [mode, setMode] = useState<"keep" | "lower">("keep");
  const [done, setDone] = useState<string | null>(null);
  const keepLev = Math.min(metrics.leverage, limits.recommendedMax);
  const runner = useBundleRunner(
    useCallback(() => {
      setDone(`${market.symbol} added to your position.`);
      setAmount("");
      void ctx.refresh();
    }, [market.symbol, ctx]),
  );
  const raw = useMemo(() => {
    try {
      return amount && Number(amount) > 0 ? parseUnits(amount, market.collateral.decimals) : 0n;
    } catch {
      return 0n;
    }
  }, [amount, market.collateral.decimals]);
  const settled = useDebounced(`${raw}:${mode}`, 300);
  const [settledRaw, settledMode] = settled.split(":") as [string, "keep" | "lower"];

  const plan = useQuery({
    queryKey: ["plan-add", ctx.chainId, market.symbol, settled, snap.timestamp.toString(), position.borrowShares.toString()],
    enabled: BigInt(settledRaw) > 0n && !!ctx.quoter,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => {
      const add = BigInt(settledRaw);
      if (settledMode === "keep") return planIncrease({ snap, position, addCollateral: add, targetLeverage: keepLev, quoter: ctx.quoter! });
      const collateral = position.collateral + add;
      return {
        args: null,
        preview: { collateral, debt: position.debt, swapCost: 0n, metrics: positionMetrics(market, { collateral, debt: position.debt }, snap.oraclePrice) },
      };
    },
  });
  const fresh_ = plan.data && !plan.isPlaceholderData && settled === `${raw}:${mode}` && raw > 0n;
  const balance = ctx.wallet.data?.collateralBalance;
  const allowance = ctx.wallet.data?.collateralAllowance;
  const overBalance = balance !== undefined && raw > balance;
  const disabledReason =
    raw === 0n ? "Enter an amount" : overBalance ? `Not enough ${market.symbol}` : !fresh_ ? (plan.isError ? "Can't add this amount" : "Calculating…") : null;

  const submit = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet.data || !ctx.quoter || !ctx.address) return;
    setDone(null);
    const user = ctx.address as Address;
    const keep = mode === "keep";
    void runner.run({
      deployment: ctx.deployment,
      chainId: ctx.chainId,
      user,
      client: ctx.client,
      approve:
        allowance !== undefined && allowance < raw
          ? { token: market.collateral.address, symbol: market.symbol, amount: raw, unlimited: false }
          : undefined,
      authorizeNonce: keep && !ctx.wallet.data.adapterAuthorized ? ctx.wallet.data.morphoNonce : undefined,
      submitLabel: keep ? `Add ${market.symbol} at ${fmtLev(keepLev)}` : `Add ${market.symbol}`,
      build: async (authorization) => {
        if (!keep) return buildSupplyCollateralBundle(ctx.deployment!, market, user, raw);
        const f = await fresh(ctx, market);
        const p = await planIncrease({ ...f, addCollateral: raw, targetLeverage: keepLev, quoter: ctx.quoter! });
        return buildOpenBundle({ deployment: ctx.deployment!, market, user }, { ...p.args, authorization });
      },
    });
  };

  return (
    <div className="grid gap-6 lg:grid-cols-2 lg:gap-10">
      <div>
        <AmountInput
          label={`Add ${market.symbol}`}
          value={amount}
          onChange={setAmount}
          symbol={market.symbol}
          balanceText={balance !== undefined ? fmtToken(balance, market.collateral.decimals) : undefined}
          onMax={balance ? () => setAmount(fmtToken(balance, market.collateral.decimals, market.collateral.decimals).replace(/,/g, "")) : undefined}
          usdText={raw > 0n ? `≈ ${fmtUsd(toHuman(raw, market.collateral.decimals) * snap.priceUsd)}` : undefined}
          error={overBalance ? `That's more than your ${fmtToken(balance!, market.collateral.decimals)} ${market.symbol}.` : null}
        />
        <div className="mt-2">
          <Segmented
            label="What to do with the new collateral"
            value={mode}
            onChange={setMode}
            className="w-full"
            options={[
              { value: "keep", label: `Keep ${fmtLev(keepLev)}` },
              { value: "lower", label: "Lower leverage" },
            ]}
          />
          <p className="mt-2 text-xs text-ink-3 text-pretty">
            {mode === "keep"
              ? `Borrows against the deposit too, so the whole position stays at ${fmtLev(keepLev)}.`
              : "Just deposits. Debt stays the same, so leverage and liquidation risk go down."}
          </p>
        </div>
        <div className="mt-5">
          <ActionButton chainId={ctx.chainId} label={mode === "keep" ? `Add and keep ${fmtLev(keepLev)}` : `Add ${market.symbol}`} disabledReason={disabledReason} running={runner.running} onClick={submit} />
          <Runner runner={runner} chainId={ctx.chainId} done={done} />
        </div>
      </div>
      <div>
        {plan.data && raw > 0n ? (
          <PlanPreview snap={snap} preview={plan.data.preview} before={metrics} dim={!fresh_} />
        ) : (
          <p className="rounded-control bg-sunk px-4 py-5 text-sm text-ink-2">Enter an amount to preview the result.</p>
        )}
        {plan.isError && raw > 0n && (
          <p className="mt-3 text-sm text-red" role="alert">
            {friendlyError(plan.error)}
          </p>
        )}
      </div>
    </div>
  );
}

/* ---------- Close ---------- */

function ClosePanel({
  market,
  snap,
  position,
  onClosed,
}: Omit<PanelProps, "metrics"> & { onClosed: (hash: Hash | undefined, chainId: number) => void }) {
  const ctx = useActionContext(market);
  const [receive, setReceive] = useState<"collateral" | "loan">("collateral");
  const runner = useBundleRunner(
    useCallback(() => {
      void ctx.refresh();
    }, [ctx]),
  );
  const plan = useQuery({
    queryKey: ["plan-close", ctx.chainId, market.symbol, receive, snap.timestamp.toString(), position.borrowShares.toString()],
    enabled: !!ctx.quoter,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: () => planClose({ snap, position, receive, quoter: ctx.quoter! }),
  });
  const fresh_ = plan.data && !plan.isPlaceholderData;

  const receiveText = (() => {
    if (!plan.data) return null;
    const a = plan.data.args;
    if (receive === "collateral") {
      const left = position.collateral - a.collateralToSell;
      return `About ${fmtToken(left > 0n ? left : 0n, market.collateral.decimals)} ${market.symbol}`;
    }
    const usdg = a.minLoanOut > position.debt ? a.minLoanOut - position.debt : 0n;
    return `At least ${fmtToken(usdg, 6, 2)} USDG`;
  })();

  const submit = () => {
    if (!ctx.client || !ctx.deployment || !ctx.wallet.data || !ctx.quoter || !ctx.address) return;
    const user = ctx.address as Address;
    void runner
      .run({
        deployment: ctx.deployment,
        chainId: ctx.chainId,
        user,
        client: ctx.client,
        authorizeNonce: ctx.wallet.data.adapterAuthorized ? undefined : ctx.wallet.data.morphoNonce,
        submitLabel: `Close ${market.symbol} position`,
        build: async (authorization) => {
          const f = await fresh(ctx, market);
          const p = await planClose({ ...f, receive, quoter: ctx.quoter! });
          return buildDeleverageBundle({ deployment: ctx.deployment!, market, user }, { ...p.args, authorization });
        },
      })
      .then((hash) => hash && onClosed(hash, ctx.chainId));
  };

  return (
    <div className="grid gap-6 lg:grid-cols-2 lg:gap-10">
      <div>
        <p className="text-sm font-medium text-ink-2" id="receive-label">
          Receive
        </p>
        <Segmented
          label="Receive"
          value={receive}
          onChange={setReceive}
          className="mt-2 w-full"
          options={[
            { value: "collateral", label: market.symbol },
            { value: "loan", label: "USDG" },
          ]}
        />
        <p className="mt-2 text-xs text-ink-3 text-pretty">
          {receive === "collateral"
            ? `Sells just enough ${market.symbol} to repay the debt and returns the rest as ${market.symbol}, plus any leftover USDG.`
            : `Sells all your ${market.symbol}, repays the debt and returns the rest as USDG.`}
        </p>
        <div className="mt-5">
          <ActionButton
            chainId={ctx.chainId}
            variant="danger"
            label={`Close position`}
            disabledReason={!fresh_ ? (plan.isError ? "Can't close right now" : "Calculating…") : null}
            running={runner.running}
            onClick={submit}
          />
          <Runner runner={runner} chainId={ctx.chainId} />
        </div>
      </div>
      <div className="rounded-control bg-sunk p-4">
        <dl className="grid grid-cols-2 gap-4">
          <Stat label="You receive" value={receiveText ?? "—"} className="col-span-2" />
          <Stat label="Debt repaid" value={`${fmtToken(position.debt, 6, 2)} USDG`} />
          <Stat label="Swap cost" value={plan.data ? fmtUsd(Number(plan.data.preview.swapCost > 0n ? plan.data.preview.swapCost : 0n) / 1e6, { cents: true }) : "—"} />
        </dl>
        {plan.isError && (
          <p className="mt-3 text-sm text-red" role="alert">
            {friendlyError(plan.error)}
          </p>
        )}
      </div>
    </div>
  );
}
