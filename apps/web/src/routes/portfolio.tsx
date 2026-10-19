import { positionMetrics, toHuman } from "@skate/sdk";
import { createFileRoute } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { Hash } from "viem";
import { MainnetPortfolio } from "../components/mainnet/MainnetViews";
import { PositionRow } from "../components/portfolio/PositionRow";
import { ClosedNotice, ConnectCard, EmptyCard, NetworkCard, RowsSkeleton } from "../components/portfolio/states";
import { Totals, TotalsSkeleton } from "../components/portfolio/Totals";
import { ShareSheet, type ShareData } from "../components/ShareSheet";
import { Notice } from "../components/ui";
import { useViewNetwork } from "../lib/network";
import { pnlFrom, useCostBasis, type PnlStatus } from "../lib/pnl";
import { hasPosition, isYieldMarket, sortMarkets, useNetwork, usePositions } from "../lib/skate";
import { useTitle } from "../lib/useTitle";

/** Portfolio: open positions, longs then Earn loops. `m` expands that market's position. */
export const Route = createFileRoute("/portfolio")({
  validateSearch: (s: Record<string, unknown>): { m?: string } => (typeof s.m === "string" && s.m ? { m: s.m } : {}),
  component: PortfolioPage,
});

type Closed = { symbol: string; hash?: Hash; chainId: number };

/** Longs first, then Earn's yield loops. A group with no positions isn't shown. */
const GROUPS = [
  { label: "Longs", yield: false },
  { label: "Earn", yield: true },
] as const;

/** Mainnet is a read-only view; testnet is the full page. */
function PortfolioPage() {
  return useViewNetwork() === "mainnet" ? <MainnetPortfolio /> : <Portfolio />;
}

function Portfolio() {
  useTitle("Portfolio");
  const { m: expanded } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { status, isConnected } = useNetwork();
  const positions = usePositions();
  const [closed, setClosed] = useState<Closed | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [share, setShare] = useState<{ open: boolean; data: ShareData | null }>({ open: false, data: null });

  const rows = useMemo(
    () =>
      positions.data
        ? sortMarkets(
            positions.data
              .filter((v) => hasPosition(v.position))
              .map((view) => ({ symbol: view.market.symbol, view, metrics: positionMetrics(view.market, view.position, view.snap.oraclePrice) })),
          )
        : null,
    [positions.data],
  );
  const basisInput = useMemo(() => rows?.map((r) => ({ market: r.view.market, collateral: r.view.position.collateral })) ?? [], [rows]);
  const basis = useCostBasis(basisInput);

  // `?m` is the one source of truth for which row is open, so links can deep-link a position.
  const onToggle = useCallback(
    (symbol: string, forceOpen?: boolean) =>
      void navigate({
        search: (prev) => (prev.m === symbol && !forceOpen ? {} : { m: symbol }),
        replace: true,
        resetScroll: false,
      }),
    [navigate],
  );
  const onBusy = useCallback((symbol: string, b: boolean) => setBusy((cur) => (b ? symbol : cur === symbol ? null : cur)), []);
  const onClosed = useCallback(
    (symbol: string, hash: Hash, chainId: number) => {
      setClosed({ symbol, hash, chainId });
      void navigate({ search: {}, replace: true, resetScroll: false });
      window.scrollTo({ top: 0, behavior: "smooth" });
    },
    [navigate],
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
  for (const r of rows ?? []) {
    const dec = r.view.market.loan.decimals;
    const eq = toHuman(r.metrics.equity, dec);
    equity += eq;
    exposure += toHuman(r.metrics.collateralValue, dec);
    debt += toHuman(r.view.position.debt, dec);
    const b = basis[r.symbol];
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
  else if (rows.length === 0) body = <EmptyCard />;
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
        />
        <div className="flex flex-col gap-3">
          {GROUPS.map((g) => {
            const list = rows.filter((r) => isYieldMarket(r.symbol) === g.yield);
            if (!list.length) return null;
            return (
              <section key={g.label} aria-labelledby={`group-${g.label}`} className="flex flex-col gap-3">
                <h2 id={`group-${g.label}`} className="flex items-baseline gap-2 px-1 pt-3 text-sm">
                  <span className="font-semibold text-ink-2">{g.label}</span>
                  <span className="num font-medium text-ink-3">{list.length}</span>
                </h2>
                <ul className="flex flex-col gap-3">
                  {list.map((r) => {
                    const b = basis[r.symbol];
                    return (
                      <li key={r.symbol}>
                        <PositionRow
                          view={r.view}
                          metrics={r.metrics}
                          open={expanded === r.symbol || busy === r.symbol}
                          locked={busy === r.symbol}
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
              </section>
            );
          })}
        </div>
      </>
    );

  return (
    <div className="mx-auto w-full max-w-[760px] pt-2 sm:pt-4">
      <h1 className="sr-only">Portfolio</h1>
      {closed && isConnected && <ClosedNotice {...closed} className="mb-5" />}
      {body}
      <ShareSheet open={share.open} onClose={closeShare} data={share.data} />
    </div>
  );
}
