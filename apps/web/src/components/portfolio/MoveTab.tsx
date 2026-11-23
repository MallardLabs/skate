import {
  accountMigrateMarketTx,
  marketKey,
  marketLabel,
  morphoAbi,
  planMoveMarket,
  readMarketSnapshot,
  readPosition,
  tokenAbi,
  toHuman,
  type AccountHolder,
  type MovePlan,
  type MoveSource,
  type PositionMetrics,
  type SkateMarket,
  type TxRequest,
} from "@skate/sdk";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState, type ReactNode } from "react";
import { encodeFunctionData, type Address } from "viem";
import { cn } from "../../lib/cn";
import { friendlyError } from "../../lib/errors";
import { fmtPct, fmtUsd } from "../../lib/format";
import {
  blockedText,
  fitLine,
  fitName,
  flashShort,
  moveFeeText,
  moveTargetRows,
  targetSub,
  useExisting,
  type MoveTargetRow,
} from "../../lib/moveMarket";
import { useOrderFor } from "../../lib/orders";
import {
  belongsTo,
  hasPosition,
  useMarketReads,
  useMorphoIdle,
  useNetwork,
  useQuoter,
  useRefreshSkate,
  useSkateClient,
  useWalletState,
  type PositionView,
} from "../../lib/skate";
import { useTxRunner, type ApproveNeed } from "../../lib/tx";
import { ActionButton, Button, Segmented, Stat } from "../ui";
import { SLOT, TxView } from "./actions";
import { fmtAmount, fmtHealth, fmtLiq, isDanger } from "./fmt";
import { movePrepare } from "./MoveStrip";

/** Fits the switch offers, in the planner's "auto" order. */
const FITS = ["walletLoan", "walletCollateral", "sell"] as const;
type Fit = (typeof FITS)[number];

/** A refused build: the plan moved past what the owner saw and approved. */
const MOVED = "Price moved. Check the new preview.";

/**
 * The markets to move to, as radios: label, LLTV and max leverage, borrow APY and what it can still lend. A row that
 * can't be picked says why in its second line.
 */
export function MoveTargetList({
  rows,
  value,
  onChange,
  loanDecimals,
}: {
  rows: MoveTargetRow[];
  value: string | null;
  onChange: (key: string) => void;
  loanDecimals: number;
}) {
  const name = useId();
  if (!rows.length) return <p className="text-[13px] font-medium text-ink-3">No other market takes this position.</p>;
  return (
    <div>
      <div aria-hidden className="flex gap-3 px-3 pb-1.5 text-xs font-medium text-ink-3">
        <span className="flex-1">Move to</span>
        <span className="w-14 text-right">Borrow</span>
        <span className="w-14 text-right">Available</span>
      </div>
      <div role="radiogroup" aria-label="Move to" className="flex flex-col gap-0.5">
        {rows.map((r) => {
          const selected = r.key === value;
          return (
            <label
              key={r.key}
              className={cn(
                "flex items-center gap-3 rounded-[14px] border px-3 py-2.5 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ink",
                selected ? "border-line-strong bg-raised" : "border-transparent",
                r.disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-ink/[0.04]",
              )}
            >
              <input
                type="radio"
                name={name}
                className="sr-only"
                checked={selected}
                disabled={!!r.disabled}
                onChange={() => onChange(r.key)}
              />
              <span className="min-w-0 flex-1">
                <span className={cn("block truncate text-sm font-semibold", r.disabled && "text-ink-3")}>{r.label}</span>
                <span className="num block truncate text-xs font-medium text-ink-3">{r.disabled ?? targetSub(r)}</span>
              </span>
              <span className={cn("num w-14 text-right text-sm font-semibold", r.disabled && "text-ink-3")}>
                {r.borrowApy === null ? "—" : fmtPct(r.borrowApy)}
              </span>
              <span className="num w-14 text-right text-sm font-semibold text-ink-2">
                {r.liquidity === null ? "—" : fmtUsd(toHuman(r.liquidity, loanDecimals), { compact: true })}
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

/** One side of the move for the preview: the position where it is now, and where the plan lands it. */
export interface MoveSideView {
  label: string;
  metrics: PositionMetrics | null;
  debt: bigint;
  collateral: bigint;
  borrowApy: number;
}

/** Before → after, or just the value when nothing changes. */
function Change({ label, from, to, tone }: { label: string; from: string; to?: string; tone?: "up" | "down" }) {
  const changed = to !== undefined && to !== from;
  return <Stat label={label} from={changed ? from : undefined} value={changed ? to : from} tone={changed ? tone : undefined} />;
}

/**
 * The Move tab's right half: market, LTV, health, liquidation, debt, borrow APY and collateral, before → after, and
 * skate9's fee. A cheaper rate shows green; landing close to liquidation, red. Where the account already holds a
 * position on the new market, the move joins it: it says so, with what's there now, and `after` is the two merged.
 */
export function MovePreview({
  before,
  after,
  joins,
  market,
  fee,
  dim,
}: {
  before: MoveSideView;
  after: MoveSideView | null;
  /** The account's own position on the new market before the move (MovePlan.existing), or null. */
  joins?: MoveSideView | null;
  market: Pick<SkateMarket, "symbol" | "loan" | "collateral">;
  /** moveFeeText, or null until planned. */
  fee: string | null;
  dim?: boolean;
}) {
  const usd = (raw: bigint) => toHuman(raw, market.loan.decimals);
  const b = before.metrics;
  const a = after?.metrics ?? null;
  const risk = a && isDanger(a.healthFactor, a.distanceToLiquidation) ? "down" : undefined;
  const cheaper = after && after.borrowApy < before.borrowApy ? "up" : undefined;
  const amount = (raw: bigint) => `${fmtAmount(raw, market.collateral.decimals)} ${market.symbol}`;
  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      <h4 className="text-[15px] font-semibold">Before and after</h4>
      {joins && (
        <div className="-mt-2">
          <p className="text-[13px] font-semibold">Joins your {joins.label} position</p>
          <p className="num text-xs font-medium text-ink-3">
            {`${amount(joins.collateral)}${joins.debt > 0n ? `, ${fmtUsd(usd(joins.debt))} debt` : ""} there now.`}
          </p>
        </div>
      )}
      <dl className={cn("grid grid-cols-2 gap-x-4 gap-y-3 transition-opacity duration-150", dim && "opacity-55")} aria-busy={dim || undefined}>
        <Change label="Market" from={before.label} to={after?.label} />
        <Change label="Borrow APY" from={fmtPct(before.borrowApy)} to={after ? fmtPct(after.borrowApy) : undefined} tone={cheaper} />
        <Change label="LTV" from={b ? fmtPct(b.ltv, 1) : "—"} to={after ? (a ? fmtPct(a.ltv, 1) : "—") : undefined} />
        <Change label="Health" from={b ? fmtHealth(b.healthFactor) : "—"} to={after ? (a ? fmtHealth(a.healthFactor) : "—") : undefined} tone={risk} />
        <Change label="Liquidation" from={b ? fmtLiq(b.liquidationPrice) : "—"} to={after ? (a ? fmtLiq(a.liquidationPrice) : "—") : undefined} tone={risk} />
        <Change label="Debt" from={fmtUsd(usd(before.debt))} to={after ? fmtUsd(usd(after.debt)) : undefined} />
        <Change label="Collateral" from={amount(before.collateral)} to={after ? amount(after.collateral) : undefined} />
        <Stat label="skate9 fee" value={fee ?? "—"} />
      </dl>
    </div>
  );
}

/** The plan's `before` or `after` side, for the preview. */
const sideView = (s: MovePlan["before"]): MoveSideView => ({
  label: marketLabel(s.market),
  metrics: s.metrics,
  debt: s.debt,
  collateral: s.collateral,
  borrowApy: s.borrowApy,
});

/**
 * Headroom on what a fit pulls from the wallet (0.5%): the move re-plans at send time, and the debt has accrued a little
 * interest since the preview (or the price moved a little), so the same fit pulls a hair more.
 */
const PULL_HEADROOM_BPS = 50n;

/** What the owner approves the account to pull: each of the plan's pulls with PULL_HEADROOM_BPS on top. */
export const approvedPulls = (plan: Pick<MovePlan, "approvals">): MovePlan["approvals"] =>
  plan.approvals.map((a) => ({ token: a.token, amount: a.amount + (a.amount * PULL_HEADROOM_BPS + 9_999n) / 10_000n }));

/** The approvals a plan needs (with headroom: approvedPulls) that the wallet's allowances to the account don't cover yet. */
export function moveApprovals(
  plan: Pick<MovePlan, "approvals">,
  m: Pick<SkateMarket, "loan" | "collateral">,
  allowance: { loan: bigint; collateral: bigint } | undefined,
  spender: Address,
): ApproveNeed[] {
  return approvedPulls(plan)
    .map((a): ApproveNeed | null => {
      const loan = a.token.toLowerCase() === m.loan.address.toLowerCase();
      const have = allowance ? (loan ? allowance.loan : allowance.collateral) : 0n;
      const symbol = loan ? m.loan.symbol : m.collateral.symbol;
      return have >= a.amount ? null : { token: a.token, symbol, amount: a.amount, unlimited: false, spender, hint: "What the move pulls, plus 0.5%" };
    })
    .filter((a): a is ApproveNeed => a !== null);
}

/**
 * A fresh plan may not pull more than the owner approved (the shown pulls with their headroom), nor take a fit the
 * owner didn't see (no fit, then a sale), nor be blocked.
 */
export function assertMoveMatches(shown: Pick<MovePlan, "fit" | "approvals">, fresh: Pick<MovePlan, "fit" | "approvals" | "blocked">): void {
  if (fresh.blocked) throw new Error(MOVED);
  if (shown.fit !== fresh.fit) throw new Error(MOVED);
  const approved = approvedPulls(shown);
  for (const a of fresh.approvals) {
    const ok = approved.find((s) => s.token.toLowerCase() === a.token.toLowerCase());
    if (!ok || a.amount > ok.amount) throw new Error(MOVED);
  }
}

/**
 * Move a whole position to another market with the same collateral and loan token, through the v12 account: the
 * account's own position (free), the wallet's (skate9's one-time fee, in collateral; the wallet signs a Morpho
 * permission and its revoke, as a move in does), or the old account's (free, once it lets the new one take over).
 * Onto a market where the account already holds a position, the move joins it (the plan sizes the merged position).
 * Pick where, see before → after, choose how to fit a lower LLTV (pay down from the wallet, add collateral, or sell
 * some in the move), then approve what it pulls and send.
 */
export function MoveTab({
  view,
  metrics,
  source,
  account,
  initialTarget,
  onBusy,
  onMoved,
}: {
  view: PositionView;
  metrics: PositionMetrics;
  source: MoveSource;
  /** The current (v12) account the position moves into. */
  account: AccountHolder;
  /** A target to start on (a nudge's). */
  initialTarget?: string | null;
  onBusy: (busy: boolean) => void;
  /** Called with the new market's key once the move lands. */
  onMoved?: (key: string) => void;
}) {
  const { market, snap, position } = view;
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const reads = useMarketReads();
  const quoter = useQuoter();
  const refresh = useRefreshSkate();
  // Balances, and allowances to the account, which pulls what a fit takes from the wallet.
  const wallet = useWalletState(market, account);
  const idle = useMorphoIdle();
  const runner = useTxRunner(refresh);
  // The account's own positions: a move onto a market where it holds one joins it.
  const existingOn = useExisting(account);
  const rows = deployment ? moveTargetRows({ d: deployment, from: market, position, source, reads: reads.data, existing: existingOn }) : [];
  const firstOpen = rows.find((r) => !r.disabled)?.key ?? null;
  const [picked, setPicked] = useState<string | null>(initialTarget ?? null);
  const toKey = picked && rows.some((r) => r.key === picked) ? picked : firstOpen;
  const row = rows.find((r) => r.key === toKey) ?? null;
  const [fitPick, setFitPick] = useState<Fit | null>(null);
  const [title, setTitle] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const orderTo = useOrderFor(toKey ?? "");
  const orderFrom = useOrderFor(source === "account" ? view.key : "");

  useEffect(() => onBusy(runner.running), [runner.running, onBusy]);
  useEffect(() => () => onBusy(false), [onBusy]);

  const w = wallet.data;
  const toSnap = row && !row.disabled ? row.snap : null;
  const plan = useQuery({
    queryKey: [
      "plan-move",
      chainId,
      view.key,
      toKey,
      fitPick,
      source,
      snap.timestamp.toString(),
      toSnap?.timestamp.toString(),
      position.borrowShares.toString(),
      position.collateral.toString(),
      w?.loanBalance.toString(),
      w?.collateralBalance.toString(),
      row?.existing?.collateral.toString(),
      row?.existing?.borrowShares.toString(),
    ],
    enabled: !!toSnap && !!quoter && !!w,
    placeholderData: keepPreviousData,
    retry: false,
    queryFn: async () => ({
      key: toKey,
      fitPick,
      plan: await planMoveMarket({
        from: snap,
        to: toSnap!,
        position,
        existing: row?.existing ?? undefined,
        source,
        fit: fitPick ?? "auto",
        wallet: { loan: w!.loanBalance, collateral: w!.collateralBalance },
        quoter: quoter!,
      }),
    }),
  });
  const p = plan.data?.key === toKey && plan.data?.fitPick === fitPick ? plan.data.plan : null;
  const ready = !!p && !plan.isFetching;
  const erred = plan.isError && !plan.isFetching;
  const short = flashShort(position, idle.data);
  const label = row ? `Move to ${row.label}` : "Move";
  // Nothing is sent while the view could still be the last wallet's (A:H674).
  const mine = !!deployment && !!address && belongsTo(deployment, address, view.holder);

  const disabledReason = !row
    ? "Pick a market"
    : row.disabled
      ? row.disabled
      : erred
        ? "Can't move there now"
        : !p
          ? "Calculating…"
          : p.blocked
            ? blockedText(p.blocked, market)
            : short
              ? `Not enough ${market.loan.symbol} in Morpho now`
              : !w || !mine
                ? "Loading wallet…"
                : null;

  const submit = async () => {
    if (!p || !row || !toSnap || !client || !deployment || !address || !quoter || !w || disabledReason) return;
    const shown = p;
    const to = row.market;
    const toLabel = row.label;
    const feeBps = toSnap.tradeFeeBps;
    const holderAddr = view.holder.address;
    const sourceAddr = source === "account" ? account.address : source === "wallet" ? address : holderAddr;
    const needs = moveApprovals(shown, market, { loan: w.loanAllowance, collateral: w.collateralAllowance }, account.address);
    // From the old account: it lets the new one take over first (creating it if needed), once.
    const allowed =
      source === "previous" &&
      (await client.readContract({ address: deployment.morpho, abi: morphoAbi, functionName: "isAuthorized", args: [holderAddr, account.address] }));
    const handover =
      source === "previous"
        ? movePrepare({ deployment, market, account, owner: address, source: holderAddr, fromOld: true, allowed, trimsOff: false })
        : [];
    // A second approval (the planner pulls one token at most, but the builder takes both) goes with the prepare step.
    const extra: TxRequest[] = needs.slice(1).map((a) => ({
      to: a.token,
      data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [account.address, a.amount] }),
    }));
    const prepare = [...extra, ...handover];
    const deployed = account.deployed || source === "previous";
    setTitle(label);
    setResult(null);
    const hash = await runner.run({
      deployment,
      chainId,
      user: address,
      client,
      approve: needs[0],
      prepare: prepare.length ? { label: handover.length ? "Allow the move" : "Approve", txs: prepare } : undefined,
      ...(source === "wallet" && { move: { authorized: account.address, nonce: w.morphoNonce } }),
      submitLabel: label,
      errorContext: { symbol: market.symbol, move: true },
      // Re-planned on fresh reads at send time, held to what the owner saw: the same fit, no more pulled than
      // approved, and skate9's fee no higher than shown.
      build: async (_, signed) => {
        const [fromSnap, freshTo] = await Promise.all([readMarketSnapshot(client, deployment, market), readMarketSnapshot(client, deployment, to)]);
        // The account's own position on `to`, read fresh: the move merges into it (none before it's deployed).
        const [moved, existing] = await Promise.all([
          readPosition(client, deployment, fromSnap, sourceAddr),
          account.deployed ? readPosition(client, deployment, freshTo, account.address) : undefined,
        ]);
        const fresh = await planMoveMarket({
          from: fromSnap,
          to: freshTo,
          position: moved,
          existing: existing && hasPosition(existing) ? existing : undefined,
          source,
          fit: shown.fit === "none" ? "auto" : shown.fit,
          quoter,
          feeBps,
        });
        assertMoveMatches(shown, fresh);
        return accountMigrateMarketTx(
          { deployment, account: { ...account, deployed }, from: market, to },
          fresh.args,
          source === "wallet" ? { source: sourceAddr, allow: signed?.[0], revoke: signed?.[1] } : { source: sourceAddr },
        );
      },
    });
    if (!hash) return;
    setResult(`Moved to ${toLabel}.`);
    onMoved?.(marketKey(to));
  };

  const fitShown = p && p.fit !== "none" ? (p.fit as Fit) : fitPick;
  const notes: string[] = [];
  if (orderFrom) notes.push("Ends the open order here.");
  if (orderTo && row) notes.push(`Ends the open order on ${row.label}.`);

  const before: MoveSideView = {
    label: marketLabel(market),
    metrics,
    debt: position.debt,
    collateral: position.collateral,
    borrowApy: snap.borrowApy,
  };

  return (
    <>
      <div className={SLOT.controls}>
        {runner.steps ? (
          <TxView steps={runner.steps} chainId={chainId} symbol={market.symbol} title={title} result={result} />
        ) : (
          <div className="flex flex-col gap-3.5">
            <MoveTargetList
              rows={rows}
              value={toKey}
              onChange={(k) => {
                setPicked(k);
                setFitPick(null);
              }}
              loanDecimals={market.loan.decimals}
            />
            {row && !row.disabled && fitShown && (
              <div className="flex flex-col gap-1.5">
                <p className="text-[13px] font-semibold">How to fit</p>
                <Segmented
                  label="How to fit"
                  value={fitShown}
                  onChange={(f) => setFitPick(f)}
                  tone="soft"
                  size="sm"
                  stretch
                  options={FITS.map((f) => ({ value: f, label: fitName(f, market) }))}
                />
                {p && <p className="num text-xs leading-snug text-ink-3">{fitLine(p, market)}</p>}
              </div>
            )}
            {notes.map((n) => (
              <p key={n} className="text-xs leading-snug text-ink-3">
                {n}
              </p>
            ))}
            {erred && <ErrorLine>{friendlyError(plan.error, { symbol: market.symbol, move: true })}</ErrorLine>}
          </div>
        )}
      </div>
      <MoveAction runner={runner}>
        <ActionButton chainId={chainId} label={label} disabledReason={disabledReason} running={runner.running} onClick={() => void submit()} className="h-12 text-[15px]" />
      </MoveAction>
      <div className={SLOT.preview}>
        <MovePreview
          before={before}
          after={p ? sideView(p.after) : null}
          joins={p?.existing ? sideView(p.existing) : null}
          market={market}
          fee={p ? moveFeeText(p, market) : null}
          dim={!!plan.data && !ready}
        />
      </div>
    </>
  );
}

function ErrorLine({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-[13px] leading-snug font-medium text-down">
      {children}
    </p>
  );
}

/** The left column's bottom slot: the button, or Done / Back once the move has run. */
function MoveAction({ runner, children }: { runner: ReturnType<typeof useTxRunner>; children: ReactNode }) {
  if (!runner.steps) return <div className={SLOT.action}>{children}</div>;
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
