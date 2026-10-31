import { accountAbi, viaAccount, type AccountHolder, type MarketSnapshot, type SkateDeployment, type SkateMarket, type TxRequest } from "@skate/sdk";
import { Scissors } from "lucide-react";
import { encodeFunctionData } from "viem";
import { cn } from "../../lib/cn";
import { trimsFactory, trimsOn, useNetwork, useRefreshSkate, useSkateClient, useTrimState, type PositionView, type TrimState } from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";
import { Toggle } from "../ui";

/** setTrims(market, on) on the account: on authorizes the market's trim contract now, off takes it away. */
export const setTrimsTx = (d: SkateDeployment, market: SkateMarket, account: AccountHolder, on: boolean): TxRequest =>
  viaAccount(d, account, encodeFunctionData({ abi: accountAbi, functionName: "setTrims", args: [market.params, on] }));

/**
 * Whether the view's position can have trims: held by a skate9 account the app can call (v7 on, deployed or the
 * current one), on a market whose trim contract the deployment pins, or whose trims the snapshot couldn't read (they
 * may act: 2026-10-29 final F-03).
 */
export const trimsApply = (view: PositionView) =>
  view.holder.kind === "account" &&
  view.ref.version !== null &&
  view.ref.version >= 7 &&
  (view.holder.deployed || view.role === "current") &&
  (!!view.snap.trims || !!view.snap.trimsUnknown);

/**
 * The switch's position and its line. With the trims known, on means they act now (trimsOn). With them unknown, the
 * account's own switch is all that's known: on unless its owner switched them off, as they may act, and on while that
 * switch is still loading or couldn't be read (the toggle waits for it), never "off" on a guess.
 */
export function trimsToggle(state: TrimState | undefined, snap: Pick<MarketSnapshot, "trims" | "trimsUnknown">, deployed: boolean): { on: boolean; hint: string } {
  const unknown = !snap.trims && !!snap.trimsUnknown;
  // An account that isn't deployed yet syncs trims on its first trade.
  const on = !deployed ? true : unknown ? !state?.off : trimsOn(state, snap);
  return { on, hint: !on ? "Off: no trims, liquidation instead." : unknown ? "Couldn't read the trim line. They may act." : "Small sales before liquidation." };
}

/**
 * Gentle trims for one position, on or off. On means they act now: the account authorized the market's trim contract
 * (an older account's own factory's) and the owner didn't switch them off. Switching on also picks up a trim contract
 * the factory replaced.
 */
export function TrimsControl({ view, className }: { view: PositionView; className?: string }) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const refresh = useRefreshSkate();
  const runner = useTxRunner(refresh);
  const account = view.holder.kind === "account" ? view.holder : null;
  const state = useTrimState(account?.deployed ? account.address : undefined, view.market, trimsApply(view), trimsFactory(view));
  if (!account || !trimsApply(view) || !deployment || !client || !address) return null;
  const { on, hint: line } = trimsToggle(state.data, view.snap, account.deployed);
  const active = runner.steps?.find((s) => s.status === "wallet" || s.status === "pending");
  const failed = runner.steps?.find((s) => s.status === "error");
  const flip = (next: boolean) =>
    void runner.run({
      deployment,
      chainId,
      user: address,
      client,
      submitLabel: next ? "Trims on" : "Trims off",
      errorContext: { symbol: view.market.symbol },
      build: () => setTrimsTx(deployment, view.market, account, next),
    });
  const hint = failed?.error ?? (active ? "Confirm in wallet" : line);
  return (
    <div className={cn("flex items-center gap-3", className)}>
      <Scissors width={15} height={15} aria-hidden className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold">Gentle trims</p>
        <p className={cn("text-xs font-medium", failed ? "text-down" : "text-ink-3")}>{hint}</p>
      </div>
      <Toggle checked={on} onChange={flip} label="Gentle trims" disabled={!!active || (account.deployed && !state.data)} />
    </div>
  );
}
