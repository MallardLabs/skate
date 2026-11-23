import { collateralValue, marketLabel, toHuman, type ActivityItem, type ActivityKind } from "@skate/sdk";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ArrowUpRight,
  ArrowRightLeft,
  Plus,
  Receipt,
  Scissors,
  ShieldCheck,
  SlidersHorizontal,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { m } from "motion/react";
import { collateralWorth } from "../../lib/activity";
import { cn } from "../../lib/cn";
import { fmtToken, fmtUsd, shortAddr } from "../../lib/format";
import { isYieldMarket } from "../../lib/skate";
import { explorerTxUrl } from "../../lib/wagmi";
import { AssetMark } from "../ui";

export type ActivityFilter = "all" | "open" | "adjust" | "close";

const GROUP: Record<ActivityKind, ActivityFilter | null> = {
  open: "open",
  increase: "adjust",
  decrease: "adjust",
  deposit: "adjust",
  withdraw: "adjust",
  borrow: "adjust",
  repay: "adjust",
  close: "close",
  liquidation: "close",
  fee: "adjust",
  trim: "adjust",
  move: "adjust",
  authorize: null,
};
export const matchesFilter = (i: ActivityItem, f: ActivityFilter) => f === "all" || GROUP[i.kind] === f;

/** What happened, in the row title. `{s}` is the market's name (marketLabel: "NVDA", "NVDA Galaxy"). */
const LABELS: Record<ActivityKind, string> = {
  open: "Opened {s}",
  increase: "Increased {s}",
  decrease: "Reduced {s}",
  close: "Closed {s}",
  deposit: "Added {s} collateral",
  withdraw: "Withdrew {s} collateral",
  borrow: "Borrowed on {s}",
  repay: "Repaid {s} debt",
  liquidation: "Liquidated {s}",
  fee: "skate9 fee on {s}",
  trim: "Trimmed {s}",
  move: "Moved {s} to your account",
  authorize: "Allowed Morpho's adapter",
};

/** Yield markets (Earn) say "loop" where a long just names the market. */
const LOOP_LABELS: Partial<Record<ActivityKind, string>> = {
  open: "Opened {s} loop",
  increase: "Increased {s} loop",
  decrease: "Reduced {s} loop",
  close: "Closed {s} loop",
  liquidation: "Liquidated {s} loop",
};

const BADGE: Record<ActivityKind, LucideIcon> = {
  open: Plus,
  increase: SlidersHorizontal,
  decrease: SlidersHorizontal,
  borrow: SlidersHorizontal,
  repay: SlidersHorizontal,
  deposit: ArrowDownToLine,
  withdraw: ArrowUpFromLine,
  close: X,
  liquidation: TriangleAlert,
  fee: Receipt,
  trim: Scissors,
  move: ArrowRightLeft,
  authorize: ShieldCheck,
};

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const abs = (x: bigint) => (x < 0n ? -x : x);
const signed = (x: bigint, decimals: number, digits: number) => `${x > 0n ? "+" : x < 0n ? "−" : ""}${fmtToken(abs(x), decimals, digits)}`;

interface Part {
  text: string;
  tone?: "down";
  /** Hidden on phones to keep one line. */
  wide?: boolean;
}

/**
 * The amounts line: collateral and debt deltas, liquidation details, and the position afterwards. With `priceAt` (the
 * oracle's price at a block), a collateral change shows what it was worth then: a chunk order's every fill at its own
 * block's price.
 */
export function amountParts(i: ActivityItem, priceAt?: (block: bigint) => bigint | undefined): Part[] {
  const mk = i.market;
  if (!mk) return [{ text: i.authorized === false ? "It can't manage your Morpho positions now" : "It can manage your Morpho positions" }];
  const sym = mk.symbol;
  const dec = mk.collateral.decimals;
  // Debt, fees and values are in the market's loan token: its own decimals and name (2026-10-29 final D-07).
  const loan = mk.loan;
  const usd = (raw: bigint | undefined) => (raw === undefined ? "" : ` (${fmtUsd(toHuman(raw, loan.decimals), { cents: true })})`);
  const parts: Part[] = [];
  if (i.kind === "liquidation" && i.liquidation) {
    const l = i.liquidation;
    const price = priceAt?.(i.blockNumber);
    parts.push({ text: `−${fmtToken(l.seized, dec, 4)} ${sym} seized${usd(price === undefined ? undefined : collateralValue(l.seized, price))}`, tone: "down" });
    parts.push({ text: `${fmtToken(l.repaid, loan.decimals, 2)} ${loan.symbol} repaid` });
    if (l.badDebt > 0n) parts.push({ text: `${fmtToken(l.badDebt, loan.decimals, 2)} ${loan.symbol} bad debt`, tone: "down" });
    parts.push({ text: `by ${shortAddr(l.liquidator)}`, wide: true });
    return parts;
  }
  if (i.kind === "move" && i.marketMove) {
    // A move between markets (v12): what left the old market, and how it fit the new one.
    const mm = i.marketMove;
    parts.push({ text: `${fmtToken(mm.collateral, dec, 4)} ${sym}` });
    if (mm.debt > 0n) parts.push({ text: `${fmtToken(mm.debt, loan.decimals, 2)} ${loan.symbol} debt` });
    if (mm.sold > 0n) parts.push({ text: `sold ${fmtToken(mm.sold, dec, 4)} ${sym} for ${fmtToken(mm.received, loan.decimals, 2)} ${loan.symbol}` });
    if (mm.pulledLoan > 0n) parts.push({ text: `${fmtToken(mm.pulledLoan, loan.decimals, 2)} ${loan.symbol} paid down` });
    if (mm.pulledCollateral > 0n) parts.push({ text: `${fmtToken(mm.pulledCollateral, dec, 4)} ${sym} added` });
    if (i.fee) parts.push({ text: `${fmtToken(i.fee, loan.decimals, 2)} ${loan.symbol} fee`, wide: true });
    if (i.feeCollateral) parts.push({ text: `${fmtToken(i.feeCollateral, dec, 4)} ${sym} fee`, wide: true });
    if (i.fromMarket) parts.push({ text: `from ${marketLabel(i.fromMarket)}`, wide: true });
    return parts;
  }
  if (i.kind === "move") {
    // Nothing traded: the same collateral and debt, now held by the account.
    parts.push({ text: `${fmtToken(abs(i.collateralDelta), dec, 4)} ${sym}` });
    if (i.debtDelta !== 0n) parts.push({ text: `${fmtToken(abs(i.debtDelta), loan.decimals, 2)} ${loan.symbol} debt` });
    if (i.feeCollateral) parts.push({ text: `${fmtToken(i.feeCollateral, dec, 4)} ${sym} fee`, wide: true });
    parts.push({ text: "no swap", wide: true });
    return parts;
  }
  if (i.collateralDelta !== 0n) parts.push({ text: `${signed(i.collateralDelta, dec, 4)} ${sym}${usd(priceAt && collateralWorth(i, priceAt))}` });
  if (i.debtDelta !== 0n)
    parts.push({ text: `${fmtToken(abs(i.debtDelta), loan.decimals, 2)} ${loan.symbol} ${i.debtDelta > 0n ? "borrowed" : "repaid"}` });
  // skate9's fee on the trade (a "fee" entry from an older account is all fee already).
  if (i.kind !== "fee") {
    if (i.fee) parts.push({ text: `${fmtToken(i.fee, loan.decimals, 2)} ${loan.symbol} fee`, wide: true });
    if (i.feeCollateral) parts.push({ text: `${fmtToken(i.feeCollateral, dec, 4)} ${sym} fee`, wide: true });
  }
  const after = i.after;
  if (after && i.kind !== "close" && (after.collateral > 0n || after.borrowShares > 0n))
    parts.push({ text: `now ${fmtToken(after.collateral, dec, 4)} ${sym}${after.borrowShares === 0n ? ", no debt" : ""}`, wide: true });
  return parts;
}

export function ActivityRow({
  item: i,
  chainId,
  index,
  priceAt,
}: {
  item: ActivityItem;
  chainId: number;
  index: number;
  priceAt?: (block: bigint) => bigint | undefined;
}) {
  const sym = i.market?.symbol;
  const name = i.market ? marketLabel(i.market) : "";
  const liquidated = i.kind === "liquidation";
  const Badge = BADGE[i.kind];
  const label = (sym && isYieldMarket(sym) && LOOP_LABELS[i.kind]) || LABELS[i.kind];
  const base =
    i.kind === "authorize"
      ? i.authorized === false
        ? "Turned off Morpho's adapter"
        : "Allowed Morpho's adapter"
      : i.kind === "move" && i.marketMove
        ? `Moved to ${name}`
        : label.replace("{s}", name);
  // A chunk order: "Opened NVDA in 4 chunks", or where it stopped if it didn't finish, and the deposit that came back.
  const c = i.chunks;
  const back = c?.refunded && i.market ? `, ${fmtUsd(toHuman(c.refunded, i.market.loan.decimals))} returned` : "";
  const title = c
    ? `${base} in ${c.total} chunks${!c.ended ? `, ${c.parts.length} so far` : c.parts.length < c.total ? `, stopped at ${c.parts.length}${back}` : ""}`
    : base;
  const parts = amountParts(i, priceAt);
  const href = explorerTxUrl(chainId, i.txHash);
  const time = i.timestamp ? timeFmt.format(new Date(i.timestamp * 1000)) : null;

  const body = (
    <>
      <span className="relative size-10 shrink-0">
        {sym ? (
          <AssetMark symbol={sym} size={40} />
        ) : (
          <span aria-hidden className="flex size-10 items-center justify-center rounded-full bg-chip text-ink-2">
            <ShieldCheck width={18} height={18} />
          </span>
        )}
        {sym && (
          <span
            aria-hidden
            className={cn(
              "absolute -right-1 -bottom-1 flex size-5 items-center justify-center rounded-full border-2 border-panel transition-colors group-hover:border-raised",
              liquidated ? "bg-down text-void" : "bg-chip text-ink",
            )}
          >
            <Badge width={11} height={11} strokeWidth={2.5} />
          </span>
        )}
      </span>
      <span className="min-w-0 flex-1">
        {/* On phones the time sits on the title line, so the amounts below get the row's full width. */}
        <span className="flex items-baseline justify-between gap-3">
          <span className={cn("truncate text-[15px] font-semibold", liquidated ? "text-down" : "text-ink")}>{title}</span>
          {time && <span className="num shrink-0 text-[13px] font-medium text-ink-3 sm:hidden">{time}</span>}
        </span>
        {/* Phones wrap between amounts (a long loop row doesn't fit one line); wider screens keep one truncated line. */}
        <span className="num mt-[3px] flex flex-wrap gap-x-3 text-[13px] leading-snug font-medium text-ink-3 sm:block sm:truncate">
          {parts.map((p, k) => (
            <span key={k} className={cn("whitespace-nowrap", k > 0 && "sm:ml-3", p.wide && "hidden sm:inline")}>
              {k > 0 && <span className="sr-only">, </span>}
              <span className={p.tone === "down" ? "text-down" : undefined}>{p.text}</span>
            </span>
          ))}
        </span>
      </span>
      <span className="hidden shrink-0 items-center gap-2.5 text-[13px] font-medium text-ink-3 sm:flex">
        {time && <span className="num">{time}</span>}
        {href && <ArrowUpRight width={16} height={16} aria-hidden className="transition-colors group-hover:text-ink" />}
      </span>
    </>
  );

  const cls = "group flex items-center gap-3.5 rounded-2xl px-3.5 py-3 sm:px-3.5";
  return (
    <m.li
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1], delay: Math.min(index, 12) * 0.035 }}
    >
      {href ? (
        <a href={href} target="_blank" rel="noreferrer noopener" className={cn(cls, "transition-colors hover:bg-raised")}>
          {body}
          <span className="sr-only"> (view transaction, opens in a new tab)</span>
        </a>
      ) : (
        <div className={cls}>{body}</div>
      )}
      {c && i.market && <ChunkParts parts={c.parts} market={i.market} chainId={chainId} />}
    </m.li>
  );
}

/** One line per chunk, each linking to its own transaction: "Chunk 2   +97.6 NVDA at $230.52". */
function ChunkParts({ parts, market, chainId }: { parts: NonNullable<ActivityItem["chunks"]>["parts"]; market: NonNullable<ActivityItem["market"]>; chainId: number }) {
  const dec = market.collateral.decimals;
  return (
    <ol className="mb-1 ml-[68px] flex flex-col gap-1.5 border-l border-line pr-3.5 pl-3.5">
      {parts.map((p) => {
        const qty = toHuman(p.collateral, dec);
        const price = qty > 0 ? toHuman(p.amountIn, market.loan.decimals) / qty : 0;
        const href = explorerTxUrl(chainId, p.txHash);
        const row = (
          <>
            <span className="text-ink-3">Chunk {p.chunk}</span>
            <span className="num text-ink-2">
              +{fmtToken(p.collateral, dec, 4)} {market.symbol} at {fmtUsd(price, { cents: true })}
            </span>
          </>
        );
        return (
          <li key={p.txHash} className="text-[13px] font-medium">
            {href ? (
              <a href={href} target="_blank" rel="noreferrer noopener" className="flex items-center justify-between gap-3 hover:underline">
                {row}
              </a>
            ) : (
              <span className="flex items-center justify-between gap-3">{row}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
