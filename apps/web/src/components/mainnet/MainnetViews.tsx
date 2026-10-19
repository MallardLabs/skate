import { toHuman, type MainnetMarketSnapshot, type MainnetOverview } from "@skate/sdk";
import { ArrowUpRight, Eye, Unplug, Wallet } from "lucide-react";
import { m } from "motion/react";
import type { ReactNode } from "react";
import { useAccount } from "wagmi";
import { openConnect } from "../../lib/connect";
import { fmtLev, fmtPct, fmtPrice, fmtUsd } from "../../lib/format";
import { mainnetExplorer, MORPHO_MARKET_URL, useMainnet } from "../../lib/mainnet";
import { setViewNetwork } from "../../lib/network";
import { fmtApy } from "../earn/fmt";
import { StateCard, stateAction } from "../StateCard";
import { AssetMark, buttonClass, ExternalLink, Skeleton, Stat } from "../ui";

/*
 * Robinhood Chain mainnet, read only: the Thesis curation vault and its markets. skate9 has no contracts there yet, so
 * every screen shows live numbers and a disabled action in place of the form.
 */

const usd = (raw: bigint) => toHuman(raw, 6);

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-5 pt-1 sm:gap-6">
      <h1 className="text-center text-[13px] font-medium text-ink-2 sm:text-lg">{title}</h1>
      <m.section
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
        className="w-full max-w-[440px] overflow-hidden rounded-[26px] border border-line bg-panel p-5 shadow-card sm:rounded-card sm:p-6"
      >
        {children}
      </m.section>
    </div>
  );
}

function ViewOnly() {
  return (
    <>
      <button type="button" disabled className={buttonClass("primary", "lg", "mt-6 w-full")}>
        View only on mainnet
      </button>
      <p className="mt-3 text-center text-xs text-ink-3">
        skate9 isn't live on mainnet yet.{" "}
        <button type="button" onClick={() => setViewNetwork("testnet")} className="font-semibold text-ink-2 hover:text-ink">
          Try it on testnet
        </button>
      </p>
    </>
  );
}

function Links({ items }: { items: { href: string | undefined; label: string }[] }) {
  return (
    <p className="mt-5 flex flex-wrap justify-center gap-x-5 gap-y-1 text-xs font-medium text-ink-3">
      {items.map(
        (i) =>
          i.href && (
            <ExternalLink key={i.label} href={i.href}>
              {i.label}
              <ArrowUpRight width={13} height={13} aria-hidden />
            </ExternalLink>
          ),
      )}
    </p>
  );
}

function Loading() {
  return (
    <div aria-busy className="space-y-4">
      <Skeleton className="h-10 w-2/3" />
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-16 w-full" />
    </div>
  );
}

function useOverview() {
  const { address } = useAccount();
  return useMainnet(address);
}

function Failed({ retry }: { retry: () => void }) {
  return (
    <StateCard
      icon={Unplug}
      title="Couldn't read mainnet"
      body="The network didn't answer."
      action={
        <button type="button" onClick={retry} className={stateAction()}>
          Try again
        </button>
      }
      className="mt-8 sm:mt-14"
    />
  );
}

/** Trade on mainnet: the Thesis NVDA market. */
export function MainnetTrade() {
  const q = useOverview();
  if (q.isError && !q.data) return <Failed retry={() => void q.refetch()} />;
  const snap = q.data?.markets.find((x) => x.market.leverageable);
  return <Page title="NVDA on Robinhood Chain">{snap ? <MarketBody snap={snap} /> : <Loading />}</Page>;
}

function MarketBody({ snap }: { snap: MainnetMarketSnapshot }) {
  const { market } = snap;
  return (
    <>
      <div className="flex items-center gap-3">
        <AssetMark symbol={market.symbol} size={40} />
        <div className="min-w-0 flex-1">
          <p className="text-base font-semibold">{market.symbol}</p>
          <p className="text-xs text-ink-3">Thesis market on Morpho</p>
        </div>
        <p className="num text-xl font-semibold">{fmtPrice(snap.price)}</p>
      </div>
      <dl className="mt-6 grid grid-cols-2 gap-x-4 gap-y-5">
        <Stat label="Borrow APY" value={fmtApy(snap.borrowApy)} />
        <Stat label="Available" value={fmtUsd(usd(snap.liquidity), { compact: true })} />
        <Stat label="Morpho max" value={fmtLev(snap.maxLeverage)} sub={`LLTV ${fmtPct(snap.lltv, 1)}`} />
        <Stat label="Utilization" value={fmtPct(snap.utilization, 1)} />
      </dl>
      <ViewOnly />
      <Links items={[{ href: MORPHO_MARKET_URL[market.id], label: "Market on Morpho" }]} />
    </>
  );
}

/** Earn on mainnet: the Thesis curation vault. */
export function MainnetEarn() {
  const q = useOverview();
  if (q.isError && !q.data) return <Failed retry={() => void q.refetch()} />;
  return <Page title="Lend USDG through the Thesis vault">{q.data ? <VaultBody data={q.data} /> : <Loading />}</Page>;
}

function VaultBody({ data }: { data: MainnetOverview }) {
  const { vault, wallet } = data;
  const total = usd(vault.totalAssets);
  const idleWeight = total > 0 ? usd(vault.idle) / total : 0;
  return (
    <>
      <div className="flex items-center gap-3">
        <AssetMark symbol="USDG" size={40} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold">{vault.name}</p>
          <p className="text-xs text-ink-3">Curated by Thesis</p>
        </div>
        <div className="text-right">
          <p className="num text-xl font-semibold">{fmtApy(vault.apy)}</p>
          <p className="text-xs text-ink-3">APY</p>
        </div>
      </div>
      <dl className="mt-6 grid grid-cols-2 gap-x-4 gap-y-5">
        <Stat label="Deposits" value={fmtUsd(total, { compact: true })} />
        <Stat label="Curator fee" value={fmtPct(vault.performanceFee, 0)} sub="of interest" />
        {wallet && <Stat label="Your deposit" value={fmtUsd(usd(wallet.vaultAssets))} />}
      </dl>
      <h2 className="mt-6 text-xs font-medium text-ink-3">Where it lends</h2>
      <ul className="mt-2 divide-y divide-line">
        {vault.allocations.map((a) => (
          <li key={a.market.market.id} className="flex items-center gap-3 py-2.5">
            <AssetMark symbol={a.market.market.collateral.symbol === "NVDA" ? "NVDA" : "BTC"} size={28} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold">{a.market.market.symbol}</p>
              <p className="text-xs text-ink-3">
                {a.market.market.matures ? "Fixed-term loans" : "Collateral for longs"}, lends at {fmtApy(a.market.supplyApy)}
              </p>
            </div>
            <span className="num text-sm font-semibold">{fmtPct(a.weight, 0)}</span>
          </li>
        ))}
        <li className="flex items-center gap-3 py-2.5">
          <AssetMark symbol="USDG" size={28} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">Idle</p>
            <p className="text-xs text-ink-3">Ready for withdrawals, earns nothing</p>
          </div>
          <span className="num text-sm font-semibold">{fmtPct(idleWeight, 0)}</span>
        </li>
      </ul>
      <ViewOnly />
      <Links items={[{ href: `${mainnetExplorer}/address/${vault.address}`, label: "Vault on the explorer" }]} />
    </>
  );
}

/** Portfolio on mainnet: the wallet's vault deposit and its own Morpho positions. */
export function MainnetPortfolio() {
  const { isConnected } = useAccount();
  const q = useOverview();
  if (!isConnected)
    return (
      <StateCard
        icon={Wallet}
        title="Connect to see your mainnet holdings"
        action={
          <button type="button" onClick={openConnect} className={stateAction()}>
            Connect
          </button>
        }
        className="mt-8 sm:mt-14"
      />
    );
  if (q.isError && !q.data) return <Failed retry={() => void q.refetch()} />;
  const w = q.data?.wallet;
  if (!w) return <Page title="Your mainnet holdings"><Loading /></Page>;
  const held = w.positions.filter((p) => p.supplied > 0n || p.collateral > 0n || p.debt > 0n);
  return (
    <Page title="Your mainnet holdings">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-5">
        <Stat label="Thesis vault" value={fmtUsd(usd(w.vaultAssets))} />
        <Stat label="USDG in wallet" value={fmtUsd(usd(w.usdgBalance))} />
      </dl>
      {held.length > 0 && (
        <ul className="mt-6 divide-y divide-line">
          {held.map((p) => (
            <li key={p.market.id} className="py-3">
              <p className="text-sm font-semibold">{p.market.symbol}</p>
              <dl className="mt-2 grid grid-cols-3 gap-x-3">
                <Stat label="Lent" value={fmtUsd(usd(p.supplied))} />
                <Stat label="Collateral" value={fmtUsd(usd(p.metrics.collateralValue))} />
                <Stat label="Debt" value={fmtUsd(usd(p.debt))} />
              </dl>
            </li>
          ))}
        </ul>
      )}
      <ViewOnly />
    </Page>
  );
}

/** Pages with nothing to show on mainnet (Activity, Faucet). */
export function MainnetOnlyTestnet() {
  return (
    <StateCard
      icon={Eye}
      title="Mainnet is view only"
      body="Trade, Earn and Portfolio show the Thesis vault and markets."
      action={
        <button type="button" onClick={() => setViewNetwork("testnet")} className={stateAction("secondary")}>
          Switch to testnet
        </button>
      }
      className="mt-8 sm:mt-14"
    />
  );
}
