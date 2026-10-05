import type { ActivityItem, ActivityKind } from "@skate/sdk";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { ConnectPrompt, NetworkGate } from "../components/gates";
import { ExternalIcon, PositionsIcon } from "../components/icons";
import { AssetMark, buttonClass, Notice, Panel, Segmented, Skeleton } from "../components/ui";
import { useActivity } from "../lib/activity";
import { cn } from "../lib/cn";
import { fmtToken, shortAddr } from "../lib/format";
import { MARKET_META, sortMarkets, useNetwork } from "../lib/skate";
import { useTitle } from "../lib/useTitle";
import { explorerTxUrl } from "../lib/wagmi";

export const Route = createFileRoute("/activity")({ component: Activity });

const LABELS: Record<ActivityKind, string> = {
  open: "Opened position",
  increase: "Increased leverage",
  decrease: "Reduced leverage",
  close: "Closed position",
  deposit: "Added collateral",
  withdraw: "Withdrew collateral",
  borrow: "Borrowed",
  repay: "Repaid debt",
  liquidation: "Liquidated",
  authorize: "Enabled Skate on Morpho",
};

const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const yearDayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const signed = (x: bigint, decimals: number, digits: number) =>
  `${x > 0n ? "+" : x < 0n ? "−" : ""}${fmtToken(x < 0n ? -x : x, decimals, digits)}`;

function Activity() {
  useTitle("Activity");
  const { status, isConnected, deployment } = useNetwork();
  const activity = useActivity();
  const [filter, setFilter] = useState("all");

  const markets = deployment ? sortMarkets(deployment.markets) : [];
  const items = useMemo(
    () => activity.data?.filter((i) => filter === "all" || i.market?.symbol === filter) ?? null,
    [activity.data, filter],
  );
  const days = useMemo(() => {
    const out: { label: string; items: ActivityItem[] }[] = [];
    const thisYear = new Date().getFullYear();
    for (const i of items ?? []) {
      const d = new Date((i.timestamp ?? 0) * 1000);
      const label = (d.getFullYear() === thisYear ? dayFmt : yearDayFmt).format(d);
      const last = out.at(-1);
      if (last?.label === label) last.items.push(i);
      else out.push({ label, items: [i] });
    }
    return out;
  }, [items]);

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="display text-4xl sm:text-5xl">Activity</h1>
          <p className="mt-2 text-ink-2">Every open, adjustment, close and liquidation on your positions.</p>
        </div>
        {isConnected && status.kind === "ok" && markets.length > 1 && (
          <Segmented
            label="Filter by market"
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[{ value: "all", label: "All" }, ...markets.map((m) => ({ value: m.symbol, label: m.symbol }))]}
          />
        )}
      </div>

      <div className="mt-8">
        {!isConnected ? (
          <ConnectPrompt
            title="Connect a wallet to see your activity"
            body="Skate rebuilds your history from Morpho Blue events on-chain. Nothing is stored anywhere else."
          />
        ) : status.kind !== "ok" ? (
          <NetworkGate status={status} />
        ) : activity.isError ? (
          <Notice tone="danger" title="Couldn't read your activity">
            The RPC didn't answer. It retries automatically.
          </Notice>
        ) : !items ? (
          <Panel className="divide-y divide-line px-5 sm:px-6">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 py-4">
                <Skeleton className="size-10 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3.5 w-40" />
                  <Skeleton className="h-4 w-20" />
                </div>
                <Skeleton className="h-4 w-24" />
              </div>
            ))}
          </Panel>
        ) : items.length === 0 ? (
          <Panel className="flex flex-col items-start gap-4 p-6 sm:p-8">
            <span className="flex size-11 items-center justify-center rounded-full bg-blue-wash text-blue">
              <PositionsIcon />
            </span>
            <div>
              <h2 className="text-lg font-semibold wide">{filter === "all" ? "No activity yet" : `No ${filter} activity yet`}</h2>
              <p className="mt-1.5 max-w-[56ch] text-sm text-ink-2 text-pretty">
                Opens, adjustments, closes and liquidations show up here as soon as they land on-chain.
              </p>
            </div>
            <Link to="/multiply/$symbol" params={{ symbol: filter === "all" ? "NVDA" : filter }} className={buttonClass("primary")}>
              Open a leveraged long
            </Link>
          </Panel>
        ) : (
          <Panel className="px-5 sm:px-6">
            {days.map((day) => (
              <section key={day.label} aria-label={day.label} className="flex flex-col gap-x-6 border-b border-line py-2 last:border-b-0 sm:flex-row">
                <h2 className="num shrink-0 pt-3 text-[13px] text-ink-3 sm:w-24 sm:pt-6">{day.label}</h2>
                <ul className="min-w-0 flex-1 divide-y divide-line">
                  {day.items.map((i) => (
                    <li key={`${i.txHash}:${i.market?.id ?? "auth"}`}>
                      <ActivityRow item={i} chainId={status.chainId} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </Panel>
        )}
      </div>
    </div>
  );
}

function ActivityRow({ item: i, chainId }: { item: ActivityItem; chainId: number }) {
  const m = i.market;
  const sym = m?.symbol;
  const dec = m?.collateral.decimals ?? 18;
  const liquidated = i.kind === "liquidation";
  const href = explorerTxUrl(chainId, i.txHash);
  const time = i.timestamp ? timeFmt.format(new Date(i.timestamp * 1000)) : null;

  let primary: string | null = null;
  let secondary: string | null = null;
  if (liquidated && i.liquidation) {
    primary = `−${fmtToken(i.liquidation.seized, dec, 4)} ${sym}`;
    secondary = `${fmtToken(i.liquidation.repaid, 6, 2)} USDG debt repaid`;
  } else if (m) {
    if (i.collateralDelta !== 0n) primary = `${signed(i.collateralDelta, dec, 4)} ${sym}`;
    if (i.debtDelta !== 0n) {
      const debt = `${signed(i.debtDelta, 6, 2)} USDG debt`;
      if (primary) secondary = debt;
      else primary = debt;
    }
  }
  const after =
    m && i.after && i.kind !== "close" && (i.after.collateral > 0n || i.after.borrowShares > 0n)
      ? `Position: ${fmtToken(i.after.collateral, dec, 4)} ${sym}${i.after.borrowShares === 0n ? ", no debt" : ""}`
      : null;

  const body = (
    <div className="flex items-center gap-3 py-4">
      {m ? (
        <AssetMark symbol={m.symbol} kind={MARKET_META[m.symbol]?.kind ?? "crypto"} />
      ) : (
        <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full bg-blue-wash text-blue">
          <PositionsIcon />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className={cn("text-[13px]", liquidated ? "font-medium text-red" : "text-ink-3")}>
          {i.kind === "authorize" && i.authorized === false ? "Revoked Skate on Morpho" : LABELS[i.kind]}
          {sym && (
            <>
              {" "}
              <span className="hidden sm:inline">
                on <span className={liquidated ? undefined : "text-ink-2"}>{sym}</span>
              </span>
            </>
          )}
        </p>
        <p className="mt-0.5 truncate text-sm font-semibold text-ink">
          {liquidated && i.liquidation ? `by ${shortAddr(i.liquidation.liquidator)}` : (MARKET_META[sym ?? ""]?.name ?? sym ?? "Bundler3 adapter")}
          {time && <span className="num ml-2 font-normal text-ink-3">{time}</span>}
        </p>
      </div>
      <div className="shrink-0 text-right">
        {primary ? <p className={cn("num text-sm font-semibold", liquidated ? "text-red" : "text-ink")}>{primary}</p> : <p className="text-ink-3">–</p>}
        {secondary && <p className="num mt-0.5 text-[13px] text-ink-3">{secondary}</p>}
        {after && <p className="num mt-0.5 hidden text-[13px] text-ink-3 sm:block">{after}</p>}
        {liquidated && i.liquidation && i.liquidation.badDebt > 0n && (
          <p className="num mt-0.5 text-[13px] text-red">{fmtToken(i.liquidation.badDebt, 6, 2)} USDG bad debt</p>
        )}
      </div>
      {href && <ExternalIcon width={14} height={14} className="hidden shrink-0 text-ink-3 sm:block" />}
    </div>
  );

  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener" className="block rounded-md hover:bg-sunk/60 -mx-2 px-2">
      {body}
      <span className="sr-only"> (view transaction, opens in a new tab)</span>
    </a>
  ) : (
    body
  );
}
