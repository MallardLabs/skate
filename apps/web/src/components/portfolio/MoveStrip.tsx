import { accountMigrateTx } from "@skate/sdk";
import { ArrowRightLeft, Scissors } from "lucide-react";
import { useMemo } from "react";
import { useActivity } from "../../lib/activity";
import { fmtUsd } from "../../lib/format";
import { useHolder, useNetwork, useRefreshSkate, useSkateClient, useWalletState, type PositionView } from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";

/**
 * A position opened before skate9 accounts is held by the wallet itself, so chunks and gentle trims can't reach it.
 * One transaction moves it into the account, with no swap: the wallet signs a permission and its revoke, and the
 * account moves the position and gives the permission back. skate9's fee applies from then on.
 */
export function MoveStrip({ view }: { view: PositionView }) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const holder = useHolder();
  const refresh = useRefreshSkate();
  const wallet = useWalletState(view.market, view.holder);
  const runner = useTxRunner(refresh);
  const account = holder.data?.kind === "account" ? holder.data : null;
  // Only markets skate9 lists (a fee or trims): the dev-only lab market stays where it is.
  const listed = view.snap.skateFeeBps > 0 || !!view.snap.trims;
  if (view.holder.kind !== "wallet" || !account || !listed || !deployment || !client || !address) return null;

  const move = () => {
    if (!wallet.data) return;
    void runner.run({
      deployment,
      chainId,
      user: address,
      client,
      move: { authorized: account.address, nonce: wallet.data.morphoNonce },
      submitLabel: `Move ${view.market.symbol}`,
      errorContext: { symbol: view.market.symbol },
      build: (_, signed) => accountMigrateTx({ deployment, market: view.market, account }, address, signed?.[0], signed?.[1]),
    });
  };

  const active = runner.steps?.find((s) => s.status === "wallet" || s.status === "pending");
  const failed = runner.steps?.find((s) => s.status === "error");
  const label = active ? (active.status === "wallet" ? "Confirm in wallet" : "Moving…") : failed ? "Try again" : "Move";
  return (
    <div className="mt-3.5 flex items-center gap-3 rounded-2xl bg-raised px-3.5 py-2.5" onClick={(e) => e.stopPropagation()}>
      <ArrowRightLeft width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold">Held by your wallet</p>
        <p className="mt-0.5 text-xs font-medium text-ink-3">
          {failed?.error ?? "Move it to your skate9 account for chunks and trims. No swap. skate9's fee applies after."}
        </p>
      </div>
      <button
        type="button"
        onClick={move}
        disabled={!!active || !wallet.data}
        className="h-7 shrink-0 rounded-full bg-ink px-3 text-xs font-semibold text-void transition-colors hover:bg-ink/90 disabled:opacity-60"
      >
        {label}
      </button>
    </div>
  );
}

/** A position trimmed in the last day: when, and what the trims cost. */
export function TrimNote({ view }: { view: PositionView }) {
  const activity = useActivity();
  const today = useMemo(() => {
    const since = Date.now() / 1000 - 86_400;
    return (activity.data ?? []).filter((i) => i.kind === "trim" && i.market?.symbol === view.market.symbol && (i.timestamp ?? 0) >= since);
  }, [activity.data, view.market.symbol]);
  if (today.length === 0) return null;
  // The fee is what the collateral taken was worth beyond the debt repaid (at today's price).
  const dec = view.market.collateral.decimals;
  const fee = today.reduce((sum, i) => {
    const taken = (Number(-i.collateralDelta) / 10 ** dec) * view.snap.priceUsd;
    const repaid = Number(-i.debtDelta) / 1e6;
    return sum + Math.max(taken - repaid, 0);
  }, 0);
  return (
    <div className="mt-3.5 flex items-center gap-3 rounded-2xl bg-raised px-3.5 py-2.5">
      <Scissors width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
      <p className="min-w-0 flex-1 truncate text-[13px] font-semibold">
        {today.length > 1 ? `Trimmed ${today.length} times today` : "Trimmed today"}
      </p>
      <span className="num shrink-0 text-xs font-medium text-ink-3">fee {fmtUsd(fee, { cents: fee < 10 })}</span>
    </div>
  );
}
