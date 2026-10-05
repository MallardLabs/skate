import { ConnectButton } from "@rainbow-me/rainbowkit";
import { toHuman, type MarketSnapshot, type PositionMetrics, type Preview } from "@skate/sdk";
import type { ReactNode } from "react";
import { useAccount, useSwitchChain } from "wagmi";
import { cn } from "../lib/cn";
import { snapBorrowApr } from "../lib/compare";
import { fmtLev, fmtPct, fmtPrice, fmtToken, fmtUsd } from "../lib/format";
import { chainName } from "../lib/wagmi";
import { HealthMeter } from "./HealthMeter";
import { Button, Stat } from "./ui";

const arrow = (a: ReactNode, b: ReactNode) => (
  <>
    <span className="text-ink-3">{a}</span>
    <span aria-hidden className="px-1 text-ink-3">
      →
    </span>
    <span className="sr-only"> to </span>
    {b}
  </>
);

/** Resulting position for a plan: exposure, debt, risk and running cost. `before` shows deltas for adjustments. */
export function PlanPreview({
  snap,
  preview,
  before,
  dim,
  className,
}: {
  snap: MarketSnapshot;
  preview: Preview;
  before?: PositionMetrics;
  dim?: boolean;
  className?: string;
}) {
  const m = snap.market;
  const met = preview.metrics;
  const lltv = Number(m.params.lltv) / 1e18;
  const debtUsd = toHuman(preview.debt, 6);
  const yearly = debtUsd * snapBorrowApr(snap);
  const exposureUsd = Number(met.collateralValue) / 1e6;
  const tone = met.healthFactor < 1 ? "danger" : undefined;
  return (
    <div className={cn("transition-opacity duration-150", dim && "opacity-55", className)} aria-busy={dim}>
      <HealthMeter distance={met.distanceToLiquidation} healthFactor={met.healthFactor} />
      <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3.5 sm:grid-cols-3">
        <Stat
          label="Leverage"
          value={before ? arrow(fmtLev(before.leverage), fmtLev(met.leverage)) : fmtLev(met.leverage)}
          tone={tone}
        />
        <Stat
          label="Exposure"
          value={`${fmtToken(preview.collateral, m.collateral.decimals, 4)} ${m.symbol}`}
          sub={fmtUsd(exposureUsd)}
        />
        <Stat label="Debt" value={`${fmtToken(preview.debt, 6, 2)} USDG`} sub={before ? `was ${fmtUsd(Number(before.collateralValue - before.equity) / 1e6)}` : undefined} />
        <Stat
          label="Liquidation price"
          value={fmtPrice(met.liquidationPrice)}
          sub={met.distanceToLiquidation === null ? "No debt" : `${fmtPct(met.distanceToLiquidation, 1)} below now`}
          tone={tone}
        />
        <Stat label="Loan-to-value" value={fmtPct(met.ltv, 1)} sub={`Liquidates at ${fmtPct(lltv, 1)}`} />
        <Stat label="Borrow APY" value={fmtPct(snap.borrowApy)} sub={`About ${fmtUsd(yearly)} a year`} />
        <Stat
          label="Swap cost"
          value={fmtUsd(Number(preview.swapCost > 0n ? preview.swapCost : 0n) / 1e6, { cents: true })}
          sub="Fees and slippage buffer"
        />
        <Stat label="Equity" value={fmtUsd(Number(met.equity) / 1e6)} sub="Exposure minus debt" />
      </dl>
    </div>
  );
}

/** The one primary button: connect → switch network → disabled reason → action. */
export function ActionButton({
  chainId,
  label,
  disabledReason,
  running,
  onClick,
  variant = "primary",
}: {
  chainId: number;
  label: string;
  disabledReason?: string | null;
  running?: boolean;
  onClick: () => void;
  variant?: "primary" | "secondary" | "danger";
}) {
  const { isConnected, chainId: walletChain } = useAccount();
  const { switchChain, isPending } = useSwitchChain();
  if (!isConnected)
    return (
      <ConnectButton.Custom>
        {({ openConnectModal, mounted }) => (
          <Button size="lg" className="w-full" onClick={openConnectModal} disabled={!mounted}>
            Connect wallet
          </Button>
        )}
      </ConnectButton.Custom>
    );
  if (walletChain !== chainId)
    return (
      <Button size="lg" className="w-full" loading={isPending} onClick={() => switchChain({ chainId: chainId as never })}>
        Switch to {chainName(chainId)}
      </Button>
    );
  return (
    <Button size="lg" variant={variant} className="w-full" disabled={!!disabledReason || running} loading={running} onClick={onClick}>
      {running ? "Working…" : (disabledReason ?? label)}
    </Button>
  );
}
