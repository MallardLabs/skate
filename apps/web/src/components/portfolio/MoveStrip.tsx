import {
  accountAbi,
  accountFactoryAbi,
  accountMigrateTx,
  authorizeSuccessorTx,
  collateralValue,
  feeRoundsUp,
  morphoAbi,
  moveTargets,
  toHuman,
  tradeFee,
  viaAccount,
  type AccountHolder,
  type MarketSnapshot,
  type SkateDeployment,
  type SkateMarket,
  type TxRequest,
  type UserPosition,
} from "@skate/sdk";
import { ArrowRightLeft, Scissors } from "lucide-react";
import { useMemo, useState } from "react";
import { encodeFunctionData, type Address } from "viem";
import { useActivity } from "../../lib/activity";
import { moveSourceOf, useMoveAccount } from "../../lib/moveMarket";
import { fmtUsd } from "../../lib/format";
import { useHolder, useMorphoIdle, useNetwork, useRefreshSkate, useSkateClient, useTrimState, useWalletState, type PositionView } from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";
import { Toggle } from "../ui";
import { fmtAmount } from "./fmt";

const WAD = 10n ** 18n;

/**
 * What a move would do: refused (`blocked`) when Morpho doesn't hold the USDG to flash the whole debt for a moment
 * (B:L-23); `inBand` when it lands at or past the trim line, a wallet move's fee taken from the collateral first, so a
 * trim could follow right after (B:I-21). Trims the snapshot couldn't read (`trimsUnknown`: a failed read, or a contract
 * the factory listed that the deployment doesn't pin yet, which the move authorizes) may start anywhere: a move with
 * debt counts as in the band (2026-10-29 final F-03).
 */
export function moveTerms(p: {
  snap: Pick<MarketSnapshot, "trims" | "trimsUnknown" | "oraclePrice" | "tradeFeeBps" | "accountVersion">;
  position: UserPosition;
  fromWallet: boolean;
  /** USDG Morpho holds idle (its balance). */
  idle: bigint;
}): { blocked: string | null; inBand: boolean; trimsUnknown: boolean } {
  const { snap, position } = p;
  const blocked = position.debt > p.idle ? "Not enough USDG in Morpho to move this now." : null;
  const fee = p.fromWallet ? tradeFee(position.collateral, snap.tradeFeeBps, feeRoundsUp(snap.accountVersion)) : 0n;
  const value = collateralValue(position.collateral - fee, snap.oraclePrice);
  const trimsUnknown = !snap.trims && !!snap.trimsUnknown;
  const past = (preLltv: bigint) => value === 0n || (position.debt * WAD) / value >= preLltv;
  const inBand = position.debt > 0n && (trimsUnknown || (!!snap.trims && past(snap.trims.preLltv)));
  return { blocked, inBand, trimsUnknown };
}

/** The move strip's line: why it can't move now, what trims may do after, or what moving gives. */
export function moveHint(terms: ReturnType<typeof moveTerms> | null, inBand: boolean, fromOld: boolean): string {
  if (terms?.blocked) return terms.blocked;
  if (inBand) return terms?.trimsUnknown ? "Couldn't read this market's trims: they may start right after." : "Lands in the trim band: trims can start right after.";
  return fromOld ? "Move it to the new skate9 account. Free, no swap." : "Move it to your skate9 account for chunks and trims. No swap.";
}

/**
 * The transactions a move needs before the migrate itself: from the old account, deploy the new one (if needed) and
 * let it take over; with `trimsOff`, switch trims off on the new account first (the migrate syncs them otherwise).
 */
export function movePrepare(p: {
  deployment: SkateDeployment;
  market: SkateMarket;
  account: AccountHolder;
  /** The connected wallet, which owns both accounts. */
  owner: Address;
  source: Address;
  fromOld: boolean;
  /** The old account already lets the new one take over. */
  allowed: boolean;
  trimsOff: boolean;
}): TxRequest[] {
  const { deployment: d, account } = p;
  const txs: TxRequest[] = [];
  const setTrims = encodeFunctionData({ abi: accountAbi, functionName: "setTrims", args: [p.market.params, false] });
  if (p.fromOld && !p.allowed) {
    if (!account.deployed) {
      txs.push({ to: d.accounts!.factory, data: encodeFunctionData({ abi: accountFactoryAbi, functionName: "createAccount", args: [p.owner] }) });
    }
    if (p.trimsOff) txs.push({ to: account.address, data: setTrims });
    txs.push(authorizeSuccessorTx(p.source, account.address));
    return txs;
  }
  if (p.trimsOff) txs.push(viaAccount(d, account, setTrims));
  return txs;
}

/**
 * A position the skate9 account doesn't hold yet, with one button to move it in, with no swap:
 * - Held by the wallet (opened before accounts): chunks and gentle trims can't reach it. The wallet signs a Morpho
 *   permission and its revoke, and the account moves the position in one transaction and gives the permission back.
 * - Held by the wallet's account on the previous skate9 version: the old account first lets the new one take its
 *   positions over (creating the new account if needed), then the new account moves each market in.
 * Moving in from the wallet pays skate9's fee on the collateral, in the asset; moving from the old account is free.
 * The move flash-borrows the whole debt from Morpho for a moment, so it waits while Morpho holds less USDG idle; one
 * that lands in the trim band says so, and can go with trims off. With a v12 account, "Other market" opens the Move
 * tab, which can land it on another market with the same collateral instead.
 */
export function MoveStrip({ view, onOtherMarket }: { view: PositionView; onOtherMarket?: () => void }) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const holder = useHolder();
  const refresh = useRefreshSkate();
  const wallet = useWalletState(view.market, view.holder);
  const idle = useMorphoIdle();
  const runner = useTxRunner(refresh);
  const account = holder.data?.kind === "account" ? holder.data : null;
  const target = useTrimState(account?.deployed ? account.address : undefined, view.market);
  const [trimsOff, setTrimsOff] = useState(false);
  const moveAccount = useMoveAccount();
  // Only markets skate9 lists (a fee or trims): the dev-only lab market stays where it is. A delisted market can't be
  // moved in (the account refuses), only closed where it is.
  const listed = (view.snap.tradeFeeBps > 0 || !!view.snap.trims) && view.snap.openCheck !== "unlisted";
  // From the wallet, or from the previous version's account (one that was deployed: only that one can let go).
  const fromOld = view.role === "previous" && view.holder.kind === "account" && view.holder.deployed;
  if ((view.role !== "wallet" && !fromOld) || !account || !listed || !deployment || !client || !address) return null;
  const source = view.holder.address;
  const elsewhere = !!onOtherMarket && !!moveSourceOf(view, moveAccount) && moveTargets(deployment, view.market).length > 0;
  const terms = idle.data === undefined ? null : moveTerms({ snap: view.snap, position: view.position, fromWallet: !fromOld, idle: idle.data });
  // Trims already off on the account for this market: the move keeps them off.
  const inBand = !!terms?.inBand && !target.data?.off;

  const move = async () => {
    const ctx = { deployment, market: view.market, account };
    const off = inBand && trimsOff;
    // The old account lets the new one take over once (ending its chunk orders); later markets only move.
    const allowed =
      fromOld && (await client.readContract({ address: deployment.morpho, abi: morphoAbi, functionName: "isAuthorized", args: [source, account.address] }));
    const prepare = movePrepare({ deployment, market: view.market, account, owner: address, source, fromOld, allowed, trimsOff: off });
    // Deployed by now: by the prepare step, or (from the old account) before it could let the new one take over.
    const deployed = fromOld || account.deployed || prepare.length > 0;
    void runner.run({
      deployment,
      chainId,
      user: address,
      client,
      prepare: prepare.length ? { label: off ? "Trims off" : "Allow the move", txs: prepare } : undefined,
      ...(!fromOld && { move: { authorized: account.address, nonce: wallet.data?.morphoNonce ?? 0n } }),
      submitLabel: `Move ${view.market.symbol}`,
      errorContext: { symbol: view.market.symbol, move: true },
      build: (_, signed) =>
        fromOld
          ? accountMigrateTx({ ...ctx, account: { ...account, deployed } }, source)
          : // A wallet move pays skate9's fee in collateral: at most the one shown, whatever lands first.
            accountMigrateTx({ ...ctx, account: { ...account, deployed } }, address, signed?.[0], signed?.[1], view.snap.tradeFeeBps),
    });
  };

  const active = runner.steps?.find((s) => s.status === "wallet" || s.status === "pending");
  const failed = runner.steps?.find((s) => s.status === "error");
  const label = active ? (active.status === "wallet" ? "Confirm in wallet" : "Moving…") : failed ? "Try again" : "Move";
  const title = fromOld ? "Held by your old skate9 account" : "Held by your wallet";
  const hint = moveHint(terms, inBand, fromOld);
  // skate9's fee on a move from the wallet: a share of the collateral, taken in the asset.
  const fee = fromOld ? 0n : tradeFee(view.position.collateral, view.snap.tradeFeeBps);
  const feeUsd = toHuman(collateralValue(fee, view.snap.oraclePrice), view.market.loan.decimals);
  return (
    <div className="mt-3 flex items-center gap-3 rounded-[14px] bg-raised px-3.5 py-[11px] sm:ml-12" onClick={(e) => e.stopPropagation()}>
      <ArrowRightLeft width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold">{title}</p>
        <p className="mt-0.5 text-xs font-medium text-ink-3">{failed?.error ?? hint}</p>
        {!failed && fee > 0n && (
          <p className="num mt-0.5 text-xs font-medium text-ink-3">
            {`skate9's fee: ${Number((view.snap.tradeFeeBps / 100).toFixed(2))}% of it, ${fmtAmount(fee, view.market.collateral.decimals)} ${view.market.symbol} (${fmtUsd(feeUsd, { cents: true })}).`}
          </p>
        )}
        {inBand && !terms?.blocked && !active && (
          <div className="mt-1.5 flex items-center gap-2 text-xs font-medium text-ink-2">
            <Toggle checked={trimsOff} onChange={setTrimsOff} label="Move with trims off" />
            <span>Move with trims off</span>
          </div>
        )}
      </div>
      {elsewhere && !active && (
        <button
          type="button"
          onClick={() => onOtherMarket?.()}
          className="hit-y pointer-coarse:relative h-7 shrink-0 rounded-full border border-line-strong px-3 text-xs font-semibold text-ink-2 transition-colors hover:text-ink"
        >
          Other market
        </button>
      )}
      <button
        type="button"
        onClick={() => void move()}
        disabled={!!active || !terms || !!terms.blocked || (!fromOld && !wallet.data)}
        className="hit-y pointer-coarse:relative h-7 shrink-0 rounded-full bg-ink px-3 text-xs font-semibold text-void transition-colors hover:bg-ink/90 disabled:opacity-60"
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
    const holder = view.holder.address.toLowerCase();
    return (activity.data ?? []).filter(
      (i) =>
        i.kind === "trim" &&
        i.market?.id.toLowerCase() === view.market.id.toLowerCase() &&
        (!i.holder || i.holder.toLowerCase() === holder) &&
        (i.timestamp ?? 0) >= since,
    );
  }, [activity.data, view.market.id, view.holder.address]);
  if (today.length === 0) return null;
  // The fee is what the collateral taken was worth beyond the debt repaid (at today's price).
  const dec = view.market.collateral.decimals;
  const fee = today.reduce((sum, i) => {
    const taken = (Number(-i.collateralDelta) / 10 ** dec) * view.snap.priceUsd;
    const repaid = toHuman(-i.debtDelta, view.market.loan.decimals);
    return sum + Math.max(taken - repaid, 0);
  }, 0);
  return (
    <div className="mt-3 flex items-center gap-3 rounded-[14px] bg-raised px-3.5 py-[11px] sm:ml-12">
      <Scissors width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
      <p className="min-w-0 flex-1 truncate text-[13px] font-semibold">
        {today.length > 1 ? `Trimmed ${today.length} times today` : "Trimmed today"}
      </p>
      <span className="num shrink-0 text-xs font-medium text-ink-3">fee {fmtUsd(fee, { cents: fee < 10 })}</span>
    </div>
  );
}
