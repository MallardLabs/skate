import {
  buildOpenBundle,
  leverageLimits,
  planIncrease,
  positionMetrics,
  readMarketSnapshot,
  readPosition,
  toHuman,
  type SkateMarket,
  type UserPosition,
} from "@skate/sdk";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { parseUnits, type Address } from "viem";
import { AmountInput } from "../components/AmountInput";
import { NetworkGate, StaleBanner } from "../components/gates";
import { LeverageSlider } from "../components/LeverageSlider";
import { PerpPanel } from "../components/perps";
import { ActionButton, PlanPreview } from "../components/Preview";
import { TxStepper } from "../components/TxStepper";
import { AssetMark, buttonClass, MarketStatus, Notice, Panel, Segmented, Skeleton } from "../components/ui";
import { cn } from "../lib/cn";
import { defaultFees, snapBorrowApr, snapSwapBps } from "../lib/compare";
import { friendlyError } from "../lib/errors";
import { fmtLev, fmtPct, fmtPrice, fmtToken, fmtUsd } from "../lib/format";
import { useFunding } from "../lib/funding";
import {
  FUNDING_ASSET,
  hasPosition,
  MARKET_META,
  MARKET_ORDER,
  useNetwork,
  usePositions,
  useQuoter,
  useRefreshSkate,
  useSkateClient,
  useSnapshots,
  useWalletState,
} from "../lib/skate";
import { useBundleRunner } from "../lib/tx";
import { useDebounced } from "../lib/useDebounced";
import { useTitle } from "../lib/useTitle";

export const Route = createFileRoute("/multiply/$symbol")({ component: Multiply });

const ZERO: UserPosition = { collateral: 0n, borrowShares: 0n, debt: 0n };
const SLIPPAGE = [10, 30, 50, 100] as const;

function Multiply() {
  const { symbol } = Route.useParams();
  useTitle(`Multiply ${symbol}`);
  const { status, deployment } = useNetwork();
  const market = deployment?.markets.find((m) => m.symbol.toLowerCase() === symbol.toLowerCase());

  return (
    <div>
      <MarketSwitcher current={market?.symbol ?? symbol} />
      {status.kind !== "ok" ? (
        <NetworkGate status={status} className="mt-6" />
      ) : !market ? (
        <Panel className="mt-6 p-6 sm:p-8">
          <h1 className="text-xl font-bold wide">There's no {symbol} market</h1>
          <p className="mt-2 text-sm text-ink-2">Skate lists NVDA, cbBTC and MSTR. Pick one above.</p>
        </Panel>
      ) : (
        <MultiplyMarket key={market.symbol} market={market} />
      )}
    </div>
  );
}

function MarketSwitcher({ current }: { current: string }) {
  return (
    <nav aria-label="Markets" className="flex flex-wrap items-center gap-2">
      {MARKET_ORDER.map((s) => (
        <Link
          key={s}
          to="/multiply/$symbol"
          params={{ symbol: s }}
          aria-current={s.toLowerCase() === current.toLowerCase() ? "page" : undefined}
          className={cn(
            "inline-flex h-9 items-center gap-2 rounded-full border px-3.5 text-sm font-semibold wide",
            s.toLowerCase() === current.toLowerCase()
              ? "border-ink bg-ink text-ice"
              : "border-line text-ink-2 hover:border-line-strong hover:text-ink",
          )}
        >
          {s}
        </Link>
      ))}
    </nav>
  );
}

function MultiplyMarket({ market }: { market: SkateMarket }) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const snaps = useSnapshots();
  const snap = snaps.data?.[market.symbol];
  const positions = usePositions();
  const existing = positions.data?.find((p) => p.market.symbol === market.symbol)?.position;
  const position = existing ?? ZERO;
  const wallet = useWalletState(market);
  const funding = useFunding();
  const quoter = useQuoter();
  const refresh = useRefreshSkate();
  const limits = leverageLimits(market.params.lltv);
  const meta = MARKET_META[market.symbol] ?? { name: market.symbol, kind: "crypto" as const };
  const lltv = Number(market.params.lltv) / 1e18;

  const [asset, setAsset] = useState<"collateral" | "loan">("collateral");
  const [amount, setAmount] = useState("");
  const [lev, setLev] = useState(() => Math.min(2, Math.floor(limits.recommendedMax * 100) / 100));
  const [slip, setSlip] = useState<number>(30);
  const [hold, setHold] = useState(30);
  const [fees, setFees] = useState(defaultFees);
  const [unlimited, setUnlimited] = useState(false);
  const [opened, setOpened] = useState<{ lev: number } | null>(null);
  const onSuccess = useCallback(() => {
    setOpened({ lev });
    setAmount("");
    void refresh();
  }, [lev, refresh]);
  const runner = useBundleRunner(onSuccess);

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
  const planKey = [
    "plan",
    chainId,
    market.symbol,
    settled,
    snap?.timestamp.toString(),
    position.collateral.toString(),
    position.borrowShares.toString(),
  ];
  const plan = useQuery({
    queryKey: planKey,
    enabled: !!snap && !!quoter && BigInt(settled.amountRaw) > 0n,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: () => {
      const raw = BigInt(settled.amountRaw);
      return planIncrease({
        snap: snap!,
        position,
        addCollateral: settled.asset === "collateral" ? raw : 0n,
        addLoan: settled.asset === "loan" ? raw : 0n,
        targetLeverage: settled.lev,
        slippageBps: settled.slip,
        quoter: quoter!,
      });
    },
  });
  const planCurrent = plan.data && !plan.isPlaceholderData && settled === inputs && amountRaw > 0n;

  const equityUsd =
    amountRaw > 0n && snap
      ? asset === "collateral"
        ? toHuman(amountRaw, token.decimals) * snap.priceUsd
        : toHuman(amountRaw, 6)
      : 0;
  // Leverage-only risk, valid before any amount is typed (ignores swap fees).
  const liqDistance = lev > 1 ? 1 - (lev - 1) / (lev * lltv) : null;
  const liqPrice = snap && liqDistance !== null ? snap.priceUsd * (1 - liqDistance) : null;

  const existingMetrics = existing && hasPosition(existing) && snap ? positionMetrics(market, existing, snap.oraclePrice) : null;

  let disabledReason: string | null = null;
  let inputError: string | null = null;
  if (!snap) disabledReason = "Loading market…";
  else if (amountRaw === 0n) disabledReason = "Enter an amount";
  else if (balance !== undefined && amountRaw > balance) {
    disabledReason = `Not enough ${token.symbol}`;
    inputError = `That's more than your ${fmtToken(balance, token.decimals)} ${token.symbol}.`;
  } else if (plan.isError && !plan.isFetching) disabledReason = "Can't open this position";
  else if (!planCurrent) disabledReason = "Calculating…";
  else if (plan.data && plan.data.args.borrowAssets > snap.liquidity) {
    disabledReason = "Not enough liquidity";
    inputError = `Only ${fmtUsd(Number(snap.liquidity) / 1e6)} USDG is available to borrow in this market right now.`;
  } else if (wallet.isPending) disabledReason = "Reading wallet…";

  const planErrorText = plan.isError
    ? /not above the current leverage/i.test(String(plan.error))
      ? `Your existing position is already above ${fmtLev(lev)}. Raise the target, or reduce leverage from Positions.`
      : friendlyError(plan.error)
    : null;

  const submit = () => {
    if (!address || !client || !deployment || !wallet.data || !quoter) return;
    setOpened(null);
    const w = wallet.data;
    void runner.run({
      deployment,
      chainId,
      user: address as Address,
      client,
      approve:
        allowance !== undefined && allowance < amountRaw
          ? { token: token.address, symbol: token.symbol, amount: amountRaw, unlimited }
          : undefined,
      authorizeNonce: w.adapterAuthorized ? undefined : w.morphoNonce,
      submitLabel: existingMetrics ? `Increase ${market.symbol} to ${fmtLev(lev)}` : `Open ${fmtLev(lev)} ${market.symbol} long`,
      build: async (authorization) => {
        // Re-plan against fresh chain state so amounts match the block the transaction lands in.
        const fresh = await readMarketSnapshot(client, deployment, market);
        const pos = await readPosition(client, deployment, fresh, address as Address);
        const p = await planIncrease({
          snap: fresh,
          position: pos,
          addCollateral: asset === "collateral" ? amountRaw : 0n,
          addLoan: asset === "loan" ? amountRaw : 0n,
          targetLeverage: lev,
          slippageBps: slip,
          quoter,
        });
        return buildOpenBundle({ deployment, market, user: address as Address }, { ...p.args, authorization });
      },
    });
  };

  return (
    <>
      <header className="mt-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="flex items-center gap-4">
          <AssetMark symbol={market.symbol} kind={meta.kind} size="lg" />
          <div>
            <h1 className="display text-4xl sm:text-5xl">Multiply {market.symbol}</h1>
            <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-2">
              <span>{meta.name}</span>
              {snap ? <span className="num text-ink">{fmtPrice(snap.priceUsd)}</span> : <Skeleton className="h-4 w-20" />}
              {snap && <MarketStatus stale={snap.priceStale} kind={meta.kind} />}
            </p>
          </div>
        </div>
        <dl className="flex gap-6 text-sm">
          <div>
            <dt className="text-xs text-ink-3">Borrow APY</dt>
            <dd className="num mt-0.5">{snap ? fmtPct(snap.borrowApy) : "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-ink-3">Available</dt>
            <dd className="num mt-0.5">{snap ? fmtUsd(Number(snap.liquidity) / 1e6, { compact: true }) : "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-ink-3">Max leverage</dt>
            <dd className="num mt-0.5">{fmtLev(limits.recommendedMax, 1)}</dd>
          </div>
        </dl>
      </header>

      {snap && <StaleBanner snap={snap} mode="open" className="mt-5" />}

      {existingMetrics && (
        <Notice
          className="mt-4"
          tone="info"
          title={`You already have a ${fmtLev(existingMetrics.leverage)} ${market.symbol} position`}
          action={
            <Link to="/positions" className="text-sm font-semibold text-blue hover:underline">
              Manage it in Positions
            </Link>
          }
        >
          A deposit here adds to it, and the leverage you pick applies to the whole position.
        </Notice>
      )}
      {snaps.isError && (
        <Notice className="mt-4" tone="danger" title="Couldn't read this market from the chain">
          The RPC didn't answer. It retries automatically.
        </Notice>
      )}

      <div className="mt-6 grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
        <Panel className="p-5 sm:p-6">
          <h2 className="sr-only">Open a leveraged long</h2>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm font-medium text-ink-2" id="deposit-asset">
              Deposit
            </span>
            <Segmented
              label="Deposit asset"
              value={asset}
              onChange={(v) => {
                setAsset(v);
                setAmount("");
              }}
              options={[
                { value: "collateral", label: market.symbol },
                { value: "loan", label: "USDG" },
              ]}
            />
          </div>
          <div className="mt-4">
            <AmountInput
              label={`Amount of ${token.symbol}`}
              value={amount}
              onChange={setAmount}
              symbol={token.symbol}
              balanceText={balance !== undefined ? fmtToken(balance, token.decimals) : undefined}
              onMax={balance ? () => setAmount(fmtToken(balance, token.decimals, token.decimals).replace(/,/g, "")) : undefined}
              usdText={equityUsd > 0 ? `≈ ${fmtUsd(equityUsd)}` : asset === "loan" ? "Swapped into " + market.symbol + " with the loan" : undefined}
              error={inputError}
            />
            {balance === 0n && (
              <p className="-mt-1 text-xs text-ink-2">
                No {token.symbol} yet?{" "}
                <Link to="/faucet" className="font-semibold text-blue hover:underline">
                  Get test tokens
                </Link>
              </p>
            )}
          </div>

          <div className="mt-6">
            <LeverageSlider
              value={lev}
              onChange={(v) => setLev(Math.round(v * 100) / 100)}
              min={1.1}
              max={limits.recommendedMax}
              hardMax={limits.max}
              valueText={`${lev.toFixed(2)} times. Liquidates after a ${fmtPct(liqDistance, 1)} price drop.`}
              marker={existingMetrics ? { value: existingMetrics.leverage, label: "Current" } : undefined}
            />
            <p className="mt-3 text-sm text-ink-2">
              At {fmtLev(lev)}, you're liquidated if {market.symbol} falls{" "}
              <span className="num font-semibold text-ink">{fmtPct(liqDistance, 1)}</span>
              {liqPrice !== null && (
                <>
                  {" "}to <span className="num font-semibold text-ink">{fmtPrice(liqPrice)}</span>
                </>
              )}
              .
            </p>
          </div>

          <div className="mt-6 border-t border-line pt-5">
            {plan.data ? (
              <PlanPreview snap={snap!} preview={plan.data.preview} dim={!planCurrent} />
            ) : (
              <p className="rounded-control bg-sunk px-4 py-5 text-sm text-ink-2">
                Enter an amount to preview your position: exposure, debt, liquidation price and what it costs to hold.
              </p>
            )}
            {planErrorText && amountRaw > 0n && (
              <p className="mt-3 text-sm text-red" role="alert">
                {planErrorText}
              </p>
            )}
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 text-sm">
            <Segmented
              label="Slippage tolerance"
              size="sm"
              value={slip}
              onChange={setSlip}
              options={SLIPPAGE.map((b) => ({ value: b, label: `${(b / 100).toFixed(1)}%` }))}
            />
            {allowance !== undefined && amountRaw > 0n && allowance < amountRaw && (
              <label className="flex items-center gap-2 text-ink-2">
                <input type="checkbox" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} className="size-4 accent-[var(--blue)]" />
                Unlimited approval
              </label>
            )}
          </div>
          <p className="mt-1.5 text-xs text-ink-3">Slippage tolerance: the most the swap price may move before the transaction reverts.</p>

          <div className="mt-5">
            <ActionButton
              chainId={chainId}
              label={existingMetrics ? `Increase to ${fmtLev(lev)}` : `Open ${fmtLev(lev)} long`}
              disabledReason={disabledReason}
              running={runner.running}
              onClick={submit}
            />
            {snap?.priceStale && !runner.steps && (
              <p className="mt-2 text-xs text-amber">The {market.symbol} price is frozen right now, so swaps cost more. See the warning above.</p>
            )}
          </div>

          {runner.steps && (
            <div className="mt-5 rounded-control border border-line p-4">
              <TxStepper steps={runner.steps} chainId={chainId} />
              {opened && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4" role="status">
                  <p className="text-sm font-semibold">
                    Your {fmtLev(opened.lev)} {market.symbol} position is open.
                  </p>
                  <Link to="/positions" className={buttonClass("secondary", "sm")}>
                    View position
                  </Link>
                </div>
              )}
            </div>
          )}
        </Panel>

        <PerpPanel
          symbol={market.symbol}
          rows={funding.data?.assets[FUNDING_ASSET[market.symbol] ?? ""]}
          fundingState={funding.isError ? "error" : funding.isPending ? "loading" : "ok"}
          equityUsd={equityUsd > 0 ? equityUsd : 10_000}
          equityIsExample={!(equityUsd > 0)}
          leverage={lev}
          holdDays={hold}
          onHoldDays={setHold}
          borrowApr={snap ? snapBorrowApr(snap) : null}
          swapCostBps={snap ? snapSwapBps(snap) : 10}
          fees={fees}
          onFees={setFees}
        />
      </div>
    </>
  );
}
