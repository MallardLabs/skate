import { marketLabel, positionMetrics, toHuman } from "@skate/sdk";
import { createFileRoute } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { Hash } from "viem";
import { MainnetPortfolio } from "../components/mainnet/MainnetViews";
import { PermissionsStrip } from "../components/portfolio/Permissions";
import { POSITION_COLS } from "../components/portfolio/fmt";
import { PositionRow } from "../components/portfolio/PositionRow";
import { ClosedNotice, ConnectCard, EmptyCard, NetworkCard, RowsSkeleton } from "../components/portfolio/states";
import { Totals, TotalsSkeleton } from "../components/portfolio/Totals";
import { MarketReadStrip } from "../components/portfolio/Unpriced";
import { ShareSheet, type ShareData } from "../components/ShareSheet";
import { Notice } from "../components/ui";
import { useViewNetwork } from "../lib/network";
import { pnlFrom, useCostBasis, type PnlStatus } from "../lib/pnl";
import { isYieldMarket, keyLabel, sortMarkets, useHoldings, useNetwork, usePositionRows, useUnpricedHoldings, type MarketViews } from "../lib/skate";
import { useTitle } from "../lib/useTitle";

/**
 * Portfolio: open positions, longs then Earn loops, one row per holder (the skate9 account, then the wallet or an older
 * account beside it). `m` expands that row: a market's key for the account's ("NVDA", "NVDA-galaxy"), `NVDA:wallet` and
 * the like for others.
 */
export const Route = createFileRoute("/portfolio")({
  validateSearch: (s: Record<string, unknown>): { m?: string } => (typeof s.m === "string" && s.m ? { m: s.m } : {}),
  component: PortfolioPage,
});

type Closed = { symbol: string; hash?: Hash; chainId: number };

const somethingUnread = (ms: MarketViews[]) => ms.some((m) => m.unreadable.length > 0);

/** Longs first, then Earn's yield loops. A group with no positions isn't shown. */
const GROUPS = [
  { label: "Longs", yield: false, cols: ["Equity", "P&L", "Liquidation"] },
  { label: "Earn", yield: true, cols: ["Net APY", "Equity", "Earned", "Liquidation rate"] },
] as const;

/** Mainnet is a read-only view; testnet is the full page. */
function PortfolioPage() {
  return useViewNetwork() === "mainnet" ? <MainnetPortfolio /> : <Portfolio />;
}

function Portfolio() {
  useTitle("Portfolio");
  const { m: expanded } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { status, isConnected, deployment } = useNetwork();
  const positions = usePositionRows();
  // A holder whose read failed this round: its rows may be missing until the next one.
  const partial = useHoldings(somethingUnread).data === true;
  // Positions on markets with no price show in MarketReadStrip, with their closes (2026-10-29 final F-01). A market or
  // holder that couldn't be read may hold something: then there's no "nothing here" (R-1).
  const held = useUnpricedHoldings().data;
  const unpriced = held?.unpriced ?? [];
  const unknown = partial || !!held?.unpricedUnread.length || !!held?.unreadMarkets.length;
  const [closed, setClosed] = useState<Closed | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [share, setShare] = useState<{ open: boolean; data: ShareData | null }>({ open: false, data: null });

  const rows = useMemo(
    () =>
      positions.data
        ? sortMarkets(
            positions.data.map((view) => ({
              key: view.key,
              symbol: view.market.symbol,
              view,
              metrics: positionMetrics(view.market, view.position, view.snap.oraclePrice),
            })),
          )
        : null,
    [positions.data],
  );
  const basisInput = useMemo(
    () => rows?.map((r) => ({ key: r.key, market: r.view.market, holder: r.view.holder.address, collateral: r.view.position.collateral })) ?? [],
    [rows],
  );
  const basis = useCostBasis(basisInput);

  // `?m` is the one source of truth for which row is open, so links can deep-link a position.
  const onToggle = useCallback(
    (key: string, forceOpen?: boolean) =>
      void navigate({
        search: (prev) => (prev.m === key && !forceOpen ? {} : { m: key }),
        replace: true,
        resetScroll: false,
      }),
    [navigate],
  );
  const onBusy = useCallback((key: string, b: boolean) => setBusy((cur) => (b ? key : cur === key ? null : cur)), []);
  const onClosed = useCallback(
    (key: string, hash: Hash, chainId: number) => {
      setClosed({ symbol: keyLabel(deployment, key.split(":")[0]!), hash, chainId });
      void navigate({ search: {}, replace: true, resetScroll: false });
      window.scrollTo({ top: 0, behavior: "smooth" });
    },
    [navigate, deployment],
  );
  const onShare = useCallback((data: ShareData) => setShare({ open: true, data }), []);
  const closeShare = useCallback(() => setShare((s) => ({ ...s, open: false })), []);

  // Totals: P&L only when every position's basis is known; a partial sum would mislead.
  let equity = 0;
  let exposure = 0;
  let debt = 0;
  let pnl = 0;
  let cost = 0;
  let pnlStatus: PnlStatus = "ready";
  // Debt needs no price, so positions on markets without one count there; their value can't, which Totals says (R-2).
  for (const v of rows ? unpriced : []) debt += toHuman(v.position.debt, v.market.loan.decimals);
  const leftOut = [...new Set(unpriced.map((v) => marketLabel(v.market)))];
  for (const r of rows ?? []) {
    const dec = r.view.market.loan.decimals;
    const eq = toHuman(r.metrics.equity, dec);
    equity += eq;
    exposure += toHuman(r.metrics.collateralValue, dec);
    debt += toHuman(r.view.position.debt, dec);
    const b = basis[r.key];
    const p = pnlFrom(eq, b);
    if (p && b?.basisUsd !== null && b?.basisUsd !== undefined) {
      pnl += p.usd;
      cost += b.basisUsd;
    } else if (b?.status === "unavailable") pnlStatus = "unavailable";
    else if (pnlStatus !== "unavailable") pnlStatus = "loading";
  }

  let body;
  if (!isConnected) body = <ConnectCard />;
  else if (status.kind !== "ok") body = <NetworkCard status={status} />;
  else if (!rows && positions.isError)
    body = <Notice tone="danger" icon={TriangleAlert} lead="Couldn't read your positions. Retrying…" className="mt-6" />;
  else if (!rows)
    body = (
      <div role="status" aria-label="Loading positions">
        <TotalsSkeleton />
        <RowsSkeleton />
      </div>
    );
  else if (rows.length === 0) body = unpriced.length || unknown ? null : <EmptyCard />;
  else
    body = (
      <>
        <Totals
          equity={equity}
          exposure={exposure}
          debt={debt}
          pnl={pnlStatus === "ready" ? pnl : null}
          pnlPct={pnlStatus === "ready" && cost > 0 ? pnl / cost : null}
          pnlStatus={pnlStatus}
          note={leftOut.length ? `Equity and exposure leave out ${leftOut.join(", ")}: no price right now.` : undefined}
        />
        <div className="mt-4 flex flex-col gap-4">
          {GROUPS.map((g) => {
            const list = rows.filter((r) => isYieldMarket(r.symbol) === g.yield);
            if (!list.length) return null;
            return (
              <section key={g.label} aria-labelledby={`group-${g.label}`}>
                <h2 id={`group-${g.label}`} className="sr-only">
                  {g.label}
                </h2>
                {/* One table per group (App v2): the column labels once, then hairline rows. */}
                <div className="rounded-[24px] border border-line bg-panel px-4 pt-1.5 pb-1 shadow-card sm:px-5">
                <div
                  aria-hidden
                  className="hidden items-center gap-4 border-b border-line py-3 text-[13px] font-medium text-ink-3 sm:grid"
                  style={{ gridTemplateColumns: g.yield ? POSITION_COLS.loop : POSITION_COLS.long }}
                >
                  <span>{g.yield ? "Earn" : "Position"}</span>
                  {g.cols.map((c) => (
                    <span key={c} className="text-right">
                      {c}
                    </span>
                  ))}
                  <span />
                </div>
                <ul className="flex flex-col divide-y divide-line">
                  {list.map((r) => {
                    const b = basis[r.key];
                    return (
                      <li key={r.key}>
                        <PositionRow
                          view={r.view}
                          metrics={r.metrics}
                          open={expanded === r.key || busy === r.key}
                          locked={busy === r.key}
                          pnlStatus={b?.status ?? "loading"}
                          basisUsd={b?.basisUsd ?? null}
                          openedAt={b?.openedAt}
                          onToggle={onToggle}
                          onBusy={onBusy}
                          onClosed={onClosed}
                          onShare={onShare}
                        />
                      </li>
                    );
                  })}
                </ul>
                </div>
              </section>
            );
          })}
        </div>
      </>
    );

  return (
    <div className="mx-auto w-full max-w-[960px] pt-2 sm:pt-4">
      <h1 className="sr-only">Portfolio</h1>
      {closed && isConnected && <ClosedNotice {...closed} className="mb-5" />}
      {isConnected && status.kind === "ok" && <PermissionsStrip className="mb-5" />}
      {isConnected && status.kind === "ok" && <MarketReadStrip className="mb-5" />}
      {isConnected && status.kind === "ok" && partial && (
        <Notice icon={TriangleAlert} lead="Couldn't read all your positions. Retrying…" className="mb-5" />
      )}
      {body}
      <ShareSheet open={share.open} onClose={closeShare} data={share.data} />
    </div>
  );
}
