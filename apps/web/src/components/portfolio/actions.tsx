import { feeOwed, readAccountFeeState, readMarketSnapshot, readPosition, type Holder, type SkateMarket } from "@skate/sdk";
import type { Address } from "viem";
import { cn } from "../../lib/cn";
import { useNetwork, useQuoter, useRefreshSkate, useSkateClient, useWalletState } from "../../lib/skate";
import type { TxStep } from "../../lib/tx";
import { ProgressRing, TxSteps } from "../TxProgress";

/**
 * Everything a manage action needs: chain, client, who holds the position (the skate9 account, or the wallet for an
 * older position), wallet state with allowances to the right spender, quoter and a refresh for after it lands.
 */
export function useActionContext(market: SkateMarket, holder: Holder) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const wallet = useWalletState(market, holder);
  const quoter = useQuoter();
  const refresh = useRefreshSkate();
  return { chainId, deployment, address: address as Address | undefined, holder, client, wallet: wallet.data, quoter, refresh };
}

export type ActionContext = ReturnType<typeof useActionContext>;

/**
 * Re-read the market, the position and skate9's fee owed right before building, so the transaction is planned on
 * fresh numbers.
 */
export async function freshState(ctx: ActionContext, market: SkateMarket) {
  const snap = await readMarketSnapshot(ctx.client!, ctx.deployment!, market);
  const position = await readPosition(ctx.client!, ctx.deployment!, snap, ctx.holder.address);
  const owed =
    ctx.holder.kind === "account" ? feeOwed(snap, position.borrowShares, await readAccountFeeState(ctx.client!, ctx.holder, market)) : 0n;
  return { snap, position, feeOwed: owed };
}

export const round2 = (v: number) => Math.round(v * 100) / 100;

/** Shown in place of the controls while a transaction runs, and after it ends. */
export function TxView({
  steps,
  chainId,
  symbol,
  title,
  result,
}: {
  steps: TxStep[];
  chainId: number;
  symbol: string;
  title: string;
  result: string | null;
}) {
  const done = steps.filter((s) => s.status === "done").length;
  const half = steps.some((s) => s.status === "pending") ? 0.5 : 0;
  const failed = steps.some((s) => s.status === "error");
  const finished = done === steps.length;
  const line = failed ? "Didn't go through." : finished ? (result ?? "Done.") : `Step ${Math.min(done + 1, steps.length)} of ${steps.length}`;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3.5">
        <ProgressRing
          progress={(done + half) / steps.length}
          symbol={symbol}
          tone={failed ? "error" : finished ? "done" : undefined}
          size={52}
        />
        <div className="min-w-0">
          <p className="truncate text-[15px] font-semibold">{title}</p>
          <p role="status" className={cn("mt-0.5 text-[13px] font-medium", failed ? "text-down" : finished ? "text-up" : "text-ink-3")}>
            {line}
          </p>
        </div>
      </div>
      <TxSteps steps={steps} chainId={chainId} />
    </div>
  );
}

/** Grid slots of the manage panel. Desktop: controls and button on the left, payoff on the right. Phone: one column. */
export const SLOT = {
  tabs: "order-0 md:col-start-1 md:row-start-1",
  controls: "order-1 min-w-0 md:order-none md:col-start-1 md:row-start-2",
  preview: "order-2 min-w-0 border-t border-line pt-5 md:order-none md:col-start-2 md:row-span-3 md:row-start-1 md:border-0 md:pt-0",
  action: "order-3 md:order-none md:col-start-1 md:row-start-3 md:self-end",
} as const;
