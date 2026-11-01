import { readMarketSnapshot, readPosition, requirePrice } from "@skate/sdk";
import type { Address } from "viem";
import { cn } from "../../lib/cn";
import {
  belongsTo,
  feeOptions,
  freshFeeBps,
  keepOwnTrims,
  useNetwork,
  useQuoter,
  useRefreshSkate,
  useSkateClient,
  useWalletState,
  type PositionView,
} from "../../lib/skate";
import type { TxStep } from "../../lib/tx";
import { ProgressRing, TxSteps } from "../TxProgress";

/** What an action needs of a view: the market and who holds the position (a priced view, or one on a market with no price). */
type ActionView = Pick<PositionView, "market" | "holder" | "ref" | "key" | "tradeFeeBps">;

/**
 * Everything a manage action needs: chain, client, the view and who holds its position (the skate9 account, an older
 * one, or the wallet), wallet state with allowances to the right spender, quoter and a refresh for after it lands.
 * `mine` is false while the view could still be the last wallet's (A:H674): nothing is sent then.
 */
export function useActionContext<V extends ActionView>(view: V) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const holder = view.holder;
  const wallet = useWalletState(view.market, holder);
  const quoter = useQuoter();
  const refresh = useRefreshSkate();
  const mine = !!deployment && !!address && belongsTo(deployment, address as Address, holder);
  return { chainId, deployment, address: address as Address | undefined, view, holder, mine, client, wallet: wallet.data, quoter, refresh };
}

export type ActionContext<V extends ActionView = PositionView> = ReturnType<typeof useActionContext<V>>;

/**
 * Re-read the market and the position right before building, so the transaction is planned on fresh numbers, with
 * skate9's fee on each trade as the holder's own factory charges it now, and its account version. An `exit` (no fee
 * cap) is sized for a rise that factory has scheduled before the plan's deadline (B:L-14). An older account's trim
 * line is its own factory's contract's, as the preview showed.
 *
 * Exits have no preview check like an add's (assertMatchesPreview), by choice (2026-10-24 #19): they plan again for the
 * end the user picked (a leverage, a close, an LTV under the trims), so a price or debt that moved since the preview
 * changes how much they sell or take out, not where the position lands. The account holds each sale to the live
 * oracle (swapBounds), and refusing a moved plan would block exits when prices move fastest.
 *
 * A market whose oracle or feed can't price it now refuses here by name (PriceUnavailableError): its positions close
 * only the ways that need no price (freshAny).
 */
export async function freshState(ctx: ActionContext, o: { exit?: boolean } = {}) {
  const f = await freshAny(ctx, o);
  return { ...f, snap: keepOwnTrims(requirePrice(f.snap), ctx.view) };
}

/**
 * The same fresh reads for a close that needs no price (repaying from the wallet, or the whole sale on a market with
 * none): the snapshot as read, priced or not (2026-10-29 final F-01).
 */
export async function freshAny(ctx: ActionContext<ActionView>, o: { exit?: boolean } = {}) {
  const snap = await readMarketSnapshot(ctx.client!, ctx.deployment!, ctx.view.market);
  const [position, fee] = await Promise.all([
    readPosition(ctx.client!, ctx.deployment!, snap, ctx.holder.address),
    freshFeeBps(ctx.client!, ctx.view, snap, o),
  ]);
  return { snap, position, ...feeOptions(ctx.view, fee) };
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
