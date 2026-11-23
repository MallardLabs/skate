import { isPriced, marketLabel, planRepayClose, planUnpricedClose, type UnpricedMarketSnapshot } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { CircleAlert, CircleOff } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/cn";
import { friendlyError } from "../../lib/errors";
import { authorizeNonceFor, repayTx, spenderFor, sweepFirst, unpricedCloseTx } from "../../lib/positionTx";
import { exitFeeBps, exitsHere, feeOptions, keyLabel, placeOf, useHolderFeeSchedule, useMarketReads, useNetwork, useUnpricedHoldings, type UnpricedView } from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";
import { feeNoticeText } from "../MarketNotices";
import { Button, Notice } from "../ui";
import { freshAny, TxView, useActionContext } from "./actions";
import { fmtAmount, fmtUsdg } from "./fmt";

/**
 * What Portfolio can't value right now (2026-10-29 final F-01): markets whose read failed, and positions on markets
 * whose oracle or feed can't price them. Those positions take nothing more, but each closes the two ways the contracts
 * keep open without a price: repaying the debt from the wallet and taking the collateral back, or selling all of it,
 * held to the quote alone (an account from v9 takes skate9's fee in collateral then).
 */
export function MarketReadStrip({ className }: { className?: string }) {
  const reads = useMarketReads();
  const holdings = useUnpricedHoldings();
  const { deployment } = useNetwork();
  // Market keys, named for display ("NVDA Galaxy").
  const failed = (reads.data?.failed ?? []).map((k) => keyLabel(deployment, k));
  const views = holdings.data?.unpriced ?? [];
  const unread = (holdings.data?.unpricedUnread ?? []).map((k) => keyLabel(deployment, k));
  // No market read at all yet: the network, not one market.
  const down = reads.isError && !reads.data;
  if (!down && !failed.length && !views.length && !unread.length) return null;
  return (
    <div className={cn("flex flex-col gap-2.5", className)}>
      {down && <Notice tone="danger" icon={CircleAlert} lead="Couldn't reach the network. Retrying." />}
      {failed.length > 0 && <Notice tone="danger" icon={CircleAlert} lead={`Couldn't read ${failed.join(", ")}. Retrying.`} />}
      {unread.length > 0 && <Notice icon={CircleAlert} lead={`Couldn't read all your ${unread.join(", ")} positions. Retrying.`} />}
      {views.map((v) => (
        <UnpricedRow key={v.key} view={v} />
      ))}
    </div>
  );
}

/** One position on a market with no price: what it holds and owes, and its two closes. */
function UnpricedRow({ view }: { view: UnpricedView }) {
  const { market, snap, position } = view;
  const sym = market.symbol;
  const loan = market.loan;
  const ctx = useActionContext(view);
  // A close carries no fee cap: it's sized for a rise that lands before its deadline (B:L-14). An unread schedule plans
  // on today's fee and says so: an exit is never refused over it (2026-10-29 final F-10).
  const schedule = useHolderFeeSchedule(view);
  const fees = feeOptions(view, exitFeeBps(view.tradeFeeBps ?? 0, schedule.data, snap.timestamp));
  const feeNote = feeNoticeText(schedule.isError ? null : schedule.data, { tradeFeeBps: view.tradeFeeBps ?? 0, timestamp: snap.timestamp });
  const can = exitsHere(view);
  const owes = position.borrowShares > 0n;
  // No swap, so no quote: the repay plan is exact from the snapshot.
  const repay = planRepayClose({ snap, position, ...fees });
  const sale = useQuery({
    queryKey: ["plan-unpriced", ctx.chainId, view.key, fees.tradeFeeBps, snap.timestamp.toString(), position.borrowShares.toString(), position.collateral.toString()],
    enabled: can && owes && !!ctx.quoter,
    retry: false,
    queryFn: () => planUnpricedClose({ snap, position, quoter: ctx.quoter!, ...fees }),
  });
  const runner = useTxRunner(ctx.refresh);
  const [title, setTitle] = useState("");

  const pull = repay.args.pull;
  const balance = ctx.wallet?.loanBalance;
  const short = balance !== undefined && balance < pull;
  const ready = !!ctx.client && !!ctx.deployment && !!ctx.wallet && !!ctx.address && ctx.mine;

  /** Repay the whole debt from the wallet and take every unit of collateral back: no swap, no price. */
  const close = () => {
    if (!ready || short) return;
    const d = ctx.deployment!;
    const w = ctx.wallet!;
    // The repay pulls at most what's approved: the 5 bps buffer covers days of interest, so the preview's amount is enough.
    const approved = w.loanAllowance >= pull ? w.loanAllowance : pull;
    setTitle(owes ? `Repay and close ${sym}` : `Withdraw ${sym}`);
    void runner.run({
      deployment: d,
      chainId: ctx.chainId,
      user: ctx.address!,
      client: ctx.client!,
      approve: pull > 0n && w.loanAllowance < pull ? { token: loan.address, symbol: loan.symbol, amount: pull, unlimited: false, spender: spenderFor(d, ctx.holder) } : undefined,
      authorizeNonce: authorizeNonceFor(ctx.holder, w, true),
      submitLabel: owes ? `Repay and close ${sym}` : `Withdraw ${sym}`,
      errorContext: { symbol: sym, exit: true },
      build: async (authorization) => {
        const f = await freshAny(ctx, { exit: true });
        const fp = planRepayClose(f);
        return repayTx(d, market, ctx.holder, { ...fp.args, pull: fp.args.pull > approved ? approved : fp.args.pull }, authorization);
      },
    });
  };

  /** Sell all of it, held to the quote: through the account (fee in collateral from v9), or the wallet's bundle. */
  const sell = () => {
    if (!ready || !sale.data) return;
    const d = ctx.deployment!;
    setTitle(`Sell all ${sym}`);
    void runner.run({
      deployment: d,
      chainId: ctx.chainId,
      user: ctx.address!,
      client: ctx.client!,
      authorizeNonce: authorizeNonceFor(ctx.holder, ctx.wallet!, true),
      // A whole close settles whatever UniversalRouter holds of the collateral: that goes to the wallet first (F-02).
      sweep: sweepFirst(ctx.client!, d, market, ctx.holder, ctx.address!),
      submitLabel: `Sell all ${sym}`,
      errorContext: { symbol: sym, exit: true },
      build: async (authorization) => {
        const f = await freshAny(ctx, { exit: true });
        if (isPriced(f.snap)) throw new Error(`${sym} has a price again. Close it from its row.`);
        const fp = await planUnpricedClose({ ...f, snap: f.snap as UnpricedMarketSnapshot, quoter: ctx.quoter! });
        return unpricedCloseTx(d, market, ctx.holder, fp, authorization);
      },
    });
  };

  // A curator's market says which one: several can share a collateral.
  const on = market.curator ? `, on ${marketLabel(market)}` : "";
  const held = `${fmtAmount(position.collateral, market.collateral.decimals)} ${sym}${owes ? `, ${fmtUsdg(position.debt, loan.symbol, loan.decimals)} owed` : ""}${on}, in ${placeOf(view.role)}.`;
  const back = `${fmtAmount(repay.returned, market.collateral.decimals)} ${sym}`;
  const saleLine = sale.data
    ? `Sell all: ≈ ${fmtUsdg(sale.data.returned > 0n ? sale.data.returned : 0n, loan.symbol, loan.decimals)} back after the debt.`
    : sale.isError
      ? friendlyError(sale.error, { symbol: sym, exit: true })
      : null;
  return (
    <div className="flex flex-col gap-2.5 rounded-2xl bg-raised px-3.5 py-3">
      <div className="flex items-start gap-3">
        <CircleOff width={16} height={16} aria-hidden className="mt-0.5 shrink-0 text-ink-2" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold">No {sym} price right now</p>
          <p className="num mt-0.5 text-xs font-medium text-ink-3">{held}</p>
        </div>
      </div>
      {!can ? (
        <p className="text-xs font-medium text-ink-3">The app can't manage this version. Exit from your wallet.</p>
      ) : runner.steps ? (
        <div className="flex flex-col gap-3">
          <TxView steps={runner.steps} chainId={ctx.chainId} symbol={sym} title={title} result="Closed." />
          {!runner.running && (
            <Button variant="secondary" size="sm" className="self-start" onClick={runner.reset}>
              {runner.steps.some((s) => s.status === "error") ? "Back" : "Done"}
            </Button>
          )}
        </div>
      ) : (
        <>
          <p className="num text-xs font-medium text-ink-3">
            {owes ? `Repay ${fmtUsdg(pull, loan.symbol, loan.decimals)} from your wallet, get ${back} back.` : `Take ${back} back.`}
          </p>
          {saleLine && <p className="num text-xs font-medium text-ink-3">{saleLine}</p>}
          {feeNote && <p className="text-xs font-medium text-ink-3">{feeNote}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={close} disabled={!ready || short}>
              {short ? `Not enough ${loan.symbol}` : owes ? "Repay and close" : "Withdraw"}
            </Button>
            {owes && sale.data && (
              <Button variant="secondary" size="sm" onClick={sell} disabled={!ready}>
                Sell all
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
