import {
  leverageLimits,
  marketKey,
  marketLabel,
  oracleAmountOut,
  worstCaseEquityLossBps,
  type MarketSnapshot,
  type SkateDeployment,
  type SkateMarket,
} from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronRight, Copy, Info, Landmark, Layers, Repeat, ShieldCheck, TriangleAlert, type LucideIcon } from "lucide-react";
import { m } from "motion/react";
import { useState, type ReactNode } from "react";
import { zeroAddress } from "viem";
import { cn } from "../../lib/cn";
import { FUNDING_API_URL, FUNDING_FIXTURE } from "../../lib/env";
import { fmtLev, fmtPct, fmtPrice, shortAddr } from "../../lib/format";
import { isUsEquityOpen, useNowMs } from "../../lib/hours";
import { marketMeta, MAX_EQUITY_LOSS_BPS, priceDigits, skateKeys, sortMarkets, useNetwork, useQuoter } from "../../lib/skate";
import { useNativeYield } from "../../lib/yields";
import { AnimatedNumber, AssetMark } from "../ui";
import { MAINNET_EXPLORER, MAINNET_FEEDS, MAINNET_USDG_FEED, MAINNET_VAULTS, RATE_TARGETS, SRC, testnetExtras } from "./reference";

/* ---------- Reference data (addresses live in reference.ts) ---------- */

/** USDG on each side of the market maker's full-range position (contracts/script/SkateSystem.sol). */
const POOL_DEPTH_USD: Record<string, number> = { cbBTC: 10e6, NVDA: 10e6, MSTR: 5e6, syrupUSDG: 350e6, mGLO: 350e6, sUSDe: 350e6 };

/** The mainnet pool each testnet pool copies (docs/robinhood-chain.md, "Mainnet DEX depth"). */
const POOL_MAINNET: Record<string, string> = {
  cbBTC: "Mainnet's deepest is v3, 0.05%",
  NVDA: "Mainnet's deepest is v3, 0.05%",
  MSTR: "Mainnet's v4 pools beat its 1% v3 pool",
  syrupUSDG: "Same as mainnet's v4 pool",
  mGLO: "Mainnet has no mGLO pool; this copies syrupUSDG's",
  sUSDe: "Testnet only; this copies syrupUSDG's",
};

type Source = { label: string; href: string } | { label: string; internal: "mstr" };

/** Why each target, from docs/rates.md (mainnet data read 2026-10-12). */
const WHY: Record<string, { confidence: string; body: string; sources: Source[] }> = {
  cbBTC: {
    confidence: "Medium-high",
    body: "No cbBTC market on Robinhood has borrowers yet. So we size-weight the 30-day borrow APY of 15 Morpho BTC markets on Ethereum, Base and Arbitrum ($2.1B borrowed): 4.87%. Aave v3 USDC agrees at 4.91%.",
    sources: [
      { label: "Morpho cbBTC/USDC", href: SRC.morphoBase },
      { label: "Aave v3 USDC", href: SRC.aaveUsdc },
    ],
  },
  NVDA: {
    confidence: "Medium-low",
    body: "Every stock-collateral market with real borrows, weighted by size: Robinhood Morpho ($1.7M at 9.2%), Kamino xStocks ($5.1M at 5.6%) and Jupiter ($4.4M at 5.4–6.2%). Result: 6.28%.",
    sources: [
      { label: "Morpho NVDA/USDG", href: SRC.morphoRhNvda },
      { label: "Kamino", href: SRC.kamino },
      { label: "Jupiter Lend", href: SRC.jupiter },
    ],
  },
  MSTR: {
    confidence: "Low",
    body: "Nobody borrows against MSTR yet. We take NVDA's 6.3% and add MSTR's extra perp funding: 11.1% against NVDA's 9.8% over 30 days, across five venues. An estimate.",
    sources: [{ label: "Live MSTR funding", internal: "mstr" }],
  },
  syrupUSDG: {
    confidence: "High",
    body: "The same market runs on Robinhood mainnet: $118M borrowed at 4.22% over 30 days, at 90% utilization.",
    sources: [{ label: "Morpho syrupUSDG/USDG", href: SRC.morphoRhSyrup }],
  },
  spUSDG: {
    confidence: "High",
    body: "The same market runs on Robinhood mainnet: $8.2M borrowed at 3.12% over 30 days, at 90% utilization.",
    sources: [{ label: "Morpho spUSDG/USDG", href: SRC.morphoRhSpUsdg }],
  },
  mGLO: {
    confidence: "High",
    body: "The same market runs on Robinhood mainnet: 5.5% on 2026-12-04.",
    sources: [{ label: "Morpho mGLO/USDG", href: SRC.morphoRhMglo }],
  },
  sUSDe: {
    confidence: "Low",
    body: "Robinhood has no sUSDe market, only plain USDe. We take that market's rate: 4.3% on 2026-12-04.",
    sources: [{ label: "Morpho USDe/USDG", href: SRC.morphoRhUsde }],
  },
};

/* ---------- Shared bits ---------- */

const rise = {
  initial: { opacity: 0, y: 10 },
  whileInView: { opacity: 1, y: 0 },
  viewport: { once: true, margin: "-40px" },
  transition: { duration: 0.35, ease: [0.22, 1, 0.36, 1] },
} as const;

const linkClass = "underline decoration-line-strong underline-offset-2 transition-colors hover:text-ink hover:decoration-ink";

function Ext({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={cn(linkClass, className)}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={copied ? "Copied" : `Copy ${label}`}
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className={cn(
        "pointer-coarse:relative -m-1 shrink-0 rounded-md p-1 text-ink-3 transition-colors hover:text-ink",
        // Touch: a 40×40 hit area grown right and down, clear of the address link beside it and the line of text above.
        "pointer-coarse:after:absolute pointer-coarse:after:top-[-2px] pointer-coarse:after:bottom-[-16px] pointer-coarse:after:right-[-18px] pointer-coarse:after:left-0 pointer-coarse:after:content-['']",
      )}
    >
      {copied ? <Check width={14} height={14} aria-hidden className="text-up" /> : <Copy width={14} height={14} aria-hidden />}
    </button>
  );
}

/** A short address that links to the explorer, with a copy button. */
function Addr({ address, explorer, base, label }: { address: string; explorer: string | null; base?: string; label: string }) {
  const href = base ?? explorer;
  return (
    <span className="inline-flex items-center gap-1.5">
      {href ? (
        <Ext href={`${href}/address/${address}`} className="num">
          {shortAddr(address)}
        </Ext>
      ) : (
        <span className="num">{shortAddr(address)}</span>
      )}
      <CopyButton value={address} label={label} />
    </span>
  );
}

function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-xs font-medium text-ink-3">{label}</dt>
      <dd className="mt-1 min-w-0 text-[13px] font-medium text-ink-2">{children}</dd>
    </div>
  );
}

const pct1 = (x: number) => `${(x * 100).toFixed(1)}%`;
const pct2 = (x: number) => fmtPct(x, 2);
const usdCompact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 0 });

/* ---------- Markets ---------- */

export function MarketCards({
  deployment,
  snaps,
  explorer,
}: {
  deployment: SkateDeployment | undefined;
  snaps: Record<string, MarketSnapshot> | undefined;
  explorer: string | null;
}) {
  const now = useNowMs(60_000);
  if (!deployment) return <p className="text-sm text-ink-3">No markets on this network.</p>;
  return (
    <ul className="flex flex-col gap-3">
      {sortMarkets(deployment.markets).map((mk, i) => (
        <m.li key={marketKey(mk)} {...rise} transition={{ ...rise.transition, delay: i * 0.04 }}>
          <MarketCard market={mk} snap={snaps?.[marketKey(mk)]} explorer={explorer} stockOpen={isUsEquityOpen(now)} />
        </m.li>
      ))}
    </ul>
  );
}

function MarketCard({
  market,
  snap,
  explorer,
  stockOpen,
}: {
  market: SkateMarket;
  snap: MarketSnapshot | undefined;
  explorer: string | null;
  stockOpen: boolean;
}) {
  const meta = marketMeta(market.symbol);
  const lltv = Number(market.params.lltv) / 1e18;
  const lim = leverageLimits(market.params.lltv);
  const feed = MAINNET_FEEDS[market.symbol];
  const vault = MAINNET_VAULTS[market.symbol];
  const yieldMarket = meta.kind === "yield";
  const stock = meta.kind === "stock";
  return (
    <article className="rounded-[20px] border border-line bg-panel p-5">
      <header className="flex items-center gap-3">
        <AssetMark symbol={market.symbol} size={36} />
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold">{marketLabel(market)}</h3>
          <p className="truncate text-[13px] text-ink-3">
            {meta.fullName ?? meta.name}
            {meta.issuer ? `, from ${meta.issuer}` : ""}
          </p>
        </div>
        <div className="text-right">
          <AnimatedNumber
            value={snap && snap.priceUsd > 0 ? snap.priceUsd : null}
            format={(n) => fmtPrice(n, priceDigits(market.symbol))}
            className="text-[15px] font-semibold"
          />
          <p className="text-xs text-ink-3">{yieldMarket ? "USDG per token" : "Oracle price"}</p>
        </div>
      </header>

      <dl className="mt-5 grid grid-cols-2 gap-x-4 gap-y-4 border-t border-line pt-4 sm:grid-cols-4">
        <Field label="Collateral">
          {market.symbol} <Addr address={market.collateral.address} explorer={explorer} label={`${market.symbol} address`} />
        </Field>
        <Field label="Loan">
          USDG <Addr address={market.loan.address} explorer={explorer} label="USDG address" />
        </Field>
        <Field label="LLTV">
          <span className="num font-semibold text-ink">{pct1(lltv)}</span>
        </Field>
        <Field label="Max leverage">
          <span className="num font-semibold text-ink">{fmtLev(lim.recommendedMax)}</span>
          <span className="block text-xs text-ink-3">
            Morpho allows <span className="num">{fmtLev(lim.max)}</span>
          </span>
        </Field>
        <Field label="Borrow APY">
          <AnimatedNumber value={snap?.borrowApy ?? null} format={pct2} className="font-semibold text-ink" />
        </Field>
        <Field label="Supply APY">
          <AnimatedNumber value={snap?.supplyApy ?? null} format={pct2} className="font-semibold text-ink" />
        </Field>
        <Field label="Utilization">
          <AnimatedNumber value={snap?.utilization ?? null} format={pct1} className="font-semibold text-ink" />
        </Field>
        <Field label="Hours">
          <span className="font-semibold text-ink">{stock ? "24/5" : "24/7"}</span>
          {stock && <span className="text-ink-3"> {stockOpen ? "open now" : "closed now"}</span>}
        </Field>
        <Field label="Oracle" className="col-span-2 sm:col-span-4">
          <span className="leading-relaxed text-pretty">
            {vault ? (
              <>
                Reads its vault, which earns the rate of the mainnet{" "}
                <Ext href={`${MAINNET_EXPLORER}/address/${vault.address}`}>{vault.name}</Ext>: {meta.issuer ?? "the issuer"}&rsquo;s
                exchange rate, not a USD price, so trades can&rsquo;t move it.{" "}
              </>
            ) : (
              <>
                Copies Chainlink&rsquo;s mainnet{" "}
                {feed ? <Ext href={`${MAINNET_EXPLORER}/address/${feed.address}`}>{feed.name}</Ext> : "feed"}
                {yieldMarket ? (
                  <>: {meta.issuer ? `${meta.issuer}’s` : "the issuer’s"} exchange rate, not a USD price, so pools can&rsquo;t move it. </>
                ) : (
                  <>
                    {" "}
                    over <Ext href={`${MAINNET_EXPLORER}/address/${MAINNET_USDG_FEED}`}>USDG / USD</Ext>.{" "}
                  </>
                )}
              </>
            )}
            Morpho oracle <Addr address={market.params.oracle} explorer={explorer} label={`${market.symbol} oracle address`} />
          </span>
        </Field>
        <Field label="Morpho market id" className="col-span-2 sm:col-span-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="num">{shortAddr(market.id)}</span>
            <CopyButton value={market.id} label={`${market.symbol} market id`} />
          </span>
        </Field>
      </dl>
    </article>
  );
}

/* ---------- Rates ---------- */

interface RateRow {
  /** The market's key (marketKey): "NVDA", "NVDA-galaxy". */
  market: string;
  /** A market mirroring mainnet's: that market's id. */
  mirror?: string;
  borrowApy: number;
  targetApy: number | null;
  rateAtTargetApy: number;
  utilization: number;
}

/** The worker's rate keeper status (GET /v1/keeper/status → rates). Absent when the worker can't be reached. */
export function useRateStatus() {
  return useQuery({
    queryKey: ["keeper-rates", FUNDING_API_URL],
    enabled: !FUNDING_FIXTURE,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: 1,
    queryFn: async ({ signal }) => {
      const res = await fetch(`${FUNDING_API_URL}/v1/keeper/status`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`Keeper status returned HTTP ${res.status}`);
      const body = (await res.json()) as { rates?: { markets?: RateRow[] } };
      return Object.fromEntries((body.rates?.markets ?? []).map((r) => [r.market, r])) as Record<string, RateRow>;
    },
  });
}

export function RateTable({
  markets,
  snaps,
  rates,
}: {
  markets: SkateMarket[];
  snaps: Record<string, MarketSnapshot> | undefined;
  rates: Record<string, RateRow> | undefined;
}) {
  const cols = "sm:grid sm:grid-cols-[minmax(0,1.3fr)_repeat(4,minmax(0,1fr))] sm:items-center sm:gap-4";
  return (
    <m.div {...rise} className="rounded-[20px] border border-line bg-panel px-5 py-1">
      <div aria-hidden className={cn("hidden border-b border-line py-3 text-xs font-medium text-ink-3", cols)}>
        <span>Market</span>
        <span className="text-right">Target</span>
        <span className="text-right">Borrow APY now</span>
        <span className="text-right">Utilization</span>
        <span className="text-right">Rate at target</span>
      </div>
      <ul>
        {markets.map((mk) => {
          // By market key: a curator's market on a shared asset has its own rate, and no target of the keeper's.
          const r = rates?.[marketKey(mk)];
          const snap = snaps?.[marketKey(mk)];
          const target = r?.targetApy ?? RATE_TARGETS[marketKey(mk)] ?? null;
          const cells: [string, ReactNode][] = [
            ["Target", <span className="num font-semibold text-ink">{target === null ? "—" : pct1(target)}</span>],
            ["Borrow APY now", <AnimatedNumber value={snap?.borrowApy ?? r?.borrowApy ?? null} format={pct2} className="font-semibold text-ink" />],
            ["Utilization", <AnimatedNumber value={snap?.utilization ?? r?.utilization ?? null} format={pct1} />],
            ["Rate at target", <AnimatedNumber value={r?.rateAtTargetApy ?? null} format={pct2} />],
          ];
          return (
            <li key={marketKey(mk)} className={cn("border-b border-line py-3.5 last:border-b-0", cols)}>
              <span className="flex items-center gap-2.5 text-sm font-semibold">
                <AssetMark symbol={mk.symbol} size={22} />
                {marketLabel(mk)}
              </span>
              <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 sm:contents">
                {cells.map(([label, value]) => (
                  <div key={label} className="min-w-0 sm:text-right">
                    <dt className="text-xs font-medium text-ink-3 sm:sr-only">{label}</dt>
                    <dd className="mt-0.5 text-sm text-ink-2 sm:mt-0">{value}</dd>
                  </div>
                ))}
              </dl>
            </li>
          );
        })}
      </ul>
    </m.div>
  );
}

const KEEPER_BOUNDS = [
  ["Step", "At most 10% of a market's supply per run."],
  ["Cap", "Never above 95% utilization. Over it, the keeper repays first."],
  ["Band", "Holds while the APY is within 0.05 points of target."],
  ["Own risk", "Its LTV stays under half the LLTV."],
  ["One at a time", "Skips a run while any keeper transaction is unconfirmed."],
] as const;

export function KeeperBounds() {
  return <CheckList items={KEEPER_BOUNDS} />;
}

export function TargetCards({ markets }: { markets: SkateMarket[] }) {
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {/* The keeper's targets are its own markets', one per asset: a curator's market beside one has none. */}
      {markets.filter((mk) => !mk.curator).map((mk, i) => {
        const why = WHY[mk.symbol];
        const target = RATE_TARGETS[mk.symbol];
        if (!why || target === undefined) return null;
        return (
          <m.li
            key={mk.symbol}
            {...rise}
            transition={{ ...rise.transition, delay: (i % 2) * 0.05 }}
            className="flex flex-col gap-2.5 rounded-tile border border-line bg-panel p-[18px]"
          >
            <div className="flex items-baseline justify-between gap-3">
              <h4 className="text-[15px] font-semibold">{mk.symbol}</h4>
              <span className="text-xs text-ink-3">Confidence: {why.confidence.toLowerCase()}</span>
            </div>
            <span className="display text-[26px] tracking-[-0.03em]">{pct1(target)}</span>
            <p className="text-[13px] leading-normal text-ink-2 text-pretty">{why.body}</p>
            <p className="mt-auto flex flex-wrap gap-x-3 gap-y-1 pt-1 text-xs text-ink-3">
              {why.sources.map((s) =>
                "href" in s ? (
                  <Ext key={s.label} href={s.href}>
                    {s.label}
                  </Ext>
                ) : (
                  <Link key={s.label} to="/" search={{ m: "MSTR" }} className={linkClass}>
                    {s.label}
                  </Link>
                ),
              )}
            </p>
          </m.li>
        );
      })}
    </ul>
  );
}

export function YieldAndCaveat() {
  const y = useNativeYield("spUSDG");
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <m.div {...rise} className="flex flex-col gap-2.5 rounded-tile border border-line bg-panel p-[18px]">
        <h4 className="text-[15px] font-semibold">spUSDG native yield</h4>
        <AnimatedNumber value={y.apy} format={pct2} className="display text-[26px] tracking-[-0.03em]" />
        <p className="text-[13px] leading-normal text-ink-2 text-pretty">
          {y.fallback ? "The 3.8% fallback while the vault can't be read. " : "Live: Spark's savings rate on the mainnet vault. "}
          Looping pays while borrowing costs less.
        </p>
        <p className="mt-auto flex flex-wrap gap-x-3 gap-y-1 pt-1 text-xs text-ink-3">
          <Ext href={SRC.spUsdgVault}>Spark vault</Ext>
          <Ext href={SRC.spark}>Spark</Ext>
        </p>
      </m.div>
      <m.div
        {...rise}
        transition={{ ...rise.transition, delay: 0.05 }}
        className="flex flex-col gap-2.5 rounded-tile border border-down/20 bg-down/5 p-[18px]"
      >
        <TriangleAlert width={18} height={18} aria-hidden className="text-down" />
        <h4 className="text-[15px] font-semibold">Mainnet can spike</h4>
        <p className="text-[13px] leading-normal text-ink-2 text-pretty">
          Robinhood&rsquo;s stock markets have few lenders. When utilization hits 100%, the rate compounds daily: NVDA&rsquo;s went from 6% to
          43% in two weeks. The targets use 30-day averages across venues, so testnet won&rsquo;t show that.
        </p>
        <p className="mt-auto pt-1 text-xs text-ink-3">
          <Ext href={SRC.morphoRhNvda}>Morpho NVDA/USDG</Ext>
        </p>
      </m.div>
    </div>
  );
}

/* ---------- Uniswap v4 ---------- */

export function SwapFlow() {
  const steps: { icon: LucideIcon; title: string; sub: string }[] = [
    { icon: Landmark, title: "Borrow", sub: "USDG from Morpho" },
    { icon: Repeat, title: "Swap", sub: "UniversalRouter, V4_SWAP" },
    { icon: Layers, title: "Supply", sub: "to Morpho as collateral" },
  ];
  return (
    <div className="rounded-[24px] border border-line bg-panel p-4 sm:p-6">
      <ol className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2.5">
        {steps.map((s, i) => (
          <m.li
            key={s.title}
            initial={{ opacity: 0, y: 8 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-40px" }}
            transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1], delay: i * 0.06 }}
            className="flex min-w-0 items-center gap-2.5 sm:flex-1"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl bg-raised p-4 sm:flex-col sm:items-start sm:gap-2.5">
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-chip">
                <s.icon width={16} height={16} />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5 sm:gap-2.5">
                <span className="text-[15px] font-semibold">
                  <span className="sr-only">{i + 1}. </span>
                  {s.title}
                </span>
                <span className="truncate text-[13px] font-medium text-ink-3">{s.sub}</span>
              </span>
            </div>
            {i < steps.length - 1 && <ChevronRight width={16} height={16} aria-hidden className="hidden shrink-0 text-ink-3 sm:block" />}
          </m.li>
        ))}
      </ol>
      <div className="mt-3.5 flex items-center gap-3">
        <span aria-hidden className="h-px flex-1 bg-line-strong" />
        <span className="text-xs font-semibold whitespace-nowrap text-ink-2">One transaction</span>
        <span aria-hidden className="h-px flex-1 bg-line-strong" />
      </div>
    </div>
  );
}

/** The $10k buy each pool is quoted for, in the loan token's own decimals. */
const impactIn = (mk: SkateMarket) => 10_000n * 10n ** BigInt(mk.loan.decimals);

/** What a $10k USDG buy costs against the oracle in each pool, fee included, from the V4Quoter. */
function useBuyCost(markets: SkateMarket[], snaps: Record<string, MarketSnapshot> | undefined) {
  const quoter = useQuoter();
  const { chainId } = useNetwork();
  return useQuery({
    queryKey: [...skateKeys.all(chainId), "docs-buy-cost", markets.map((mk) => marketKey(mk)).join(",")],
    enabled: !!quoter && !!snaps,
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: async () => {
      const out = await Promise.all(
        markets.map(async (mk) => {
          const snap = snaps![marketKey(mk)];
          if (!snap || snap.oraclePrice <= 0n) return [mk.symbol, null] as const;
          try {
            const got = await quoter!.quote(mk.pool, mk.loan.address, impactIn(mk));
            const fair = oracleAmountOut(impactIn(mk), snap.oraclePrice, "buyCollateral");
            return [mk.symbol, fair > 0n ? Number(fair - got) / Number(fair) : null] as const;
          } catch {
            return [mk.symbol, null] as const;
          }
        }),
      );
      return Object.fromEntries(out) as Record<string, number | null>;
    },
  });
}

export function PoolTable({ markets: all, snaps }: { markets: SkateMarket[]; snaps: Record<string, MarketSnapshot> | undefined }) {
  // A vault market has no pool: it enters and exits through its vault, at the vault's rate. Curators' markets on one
  // asset trade through the same pool: it shows once.
  const markets = all.filter((mk, i) => !mk.vault && all.findIndex((x) => x.symbol === mk.symbol) === i);
  const vaults = all.filter((mk) => mk.vault).map((mk) => mk.symbol);
  const cost = useBuyCost(markets, snaps);
  const cols = "sm:grid sm:grid-cols-[minmax(0,2fr)_repeat(5,minmax(0,1fr))] sm:items-center sm:gap-4";
  return (
    <m.div {...rise} className="rounded-[20px] border border-line bg-panel px-5 py-1">
      <div aria-hidden className={cn("hidden border-b border-line py-3 text-xs font-medium text-ink-3", cols)}>
        <span>Pool</span>
        <span className="text-right">Fee</span>
        <span className="text-right">Tick spacing</span>
        <span className="text-right">Depth</span>
        <span className="text-right">$10k buy</span>
        <span className="text-right">Off oracle</span>
      </div>
      <ul>
        {markets.map((mk) => {
          const snap = snaps?.[marketKey(mk)];
          const dev = snap && Number.isFinite(snap.poolDeviationBps) ? snap.poolDeviationBps / 10_000 : null;
          const depth = POOL_DEPTH_USD[mk.symbol];
          const cells: [string, ReactNode][] = [
            ["Fee", <span className="num font-semibold text-ink">{fmtPct(mk.pool.fee / 1e6, 2)}</span>],
            ["Tick spacing", <span className="num">{mk.pool.tickSpacing}</span>],
            ["Depth", <span className="num">{depth ? `${usdCompact.format(depth)} a side` : "—"}</span>],
            ["$10k buy", <AnimatedNumber value={cost.data?.[mk.symbol] ?? null} format={pct2} />],
            ["Off oracle", <AnimatedNumber value={dev} format={pct2} />],
          ];
          return (
            <li key={mk.symbol} className={cn("border-b border-line py-3.5 last:border-b-0", cols)}>
              <span className="flex min-w-0 items-center gap-2.5">
                <AssetMark symbol={mk.symbol} size={22} />
                <span className="min-w-0">
                  <span className="block text-sm font-semibold">{mk.symbol}/USDG</span>
                  <span className="block text-xs text-ink-3">
                    {mk.pool.hooks === zeroAddress ? "No hooks. " : "Has a hook. "}
                    {POOL_MAINNET[mk.symbol] ?? ""}
                  </span>
                </span>
              </span>
              <dl className="mt-3 grid grid-cols-3 gap-x-4 gap-y-2.5 sm:contents">
                {cells.map(([label, value]) => (
                  <div key={label} className="min-w-0 sm:text-right">
                    <dt className="text-xs font-medium text-ink-3 sm:sr-only">{label}</dt>
                    <dd className="mt-0.5 text-sm text-ink-2 sm:mt-0">{value}</dd>
                  </div>
                ))}
              </dl>
            </li>
          );
        })}
      </ul>
      {vaults.length > 0 && (
        <p className="border-t border-line py-3.5 text-xs text-ink-3">
          {vaults.join(", ")} has no pool. Like mainnet, it goes in and out through its vault, at the vault&rsquo;s rate.
        </p>
      )}
    </m.div>
  );
}

export function SwapperCompare() {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <m.div {...rise} className="flex flex-col gap-2.5 rounded-[20px] border border-line bg-panel p-5">
        <span className="text-[13px] font-semibold text-ink-2">Before: oracle swapper</span>
        <p className="text-[13px] leading-normal text-ink-3 text-pretty">
          An endlessly deep mock filled every swap at the oracle price, less a flat fee. No price impact, and a quote never failed.
        </p>
      </m.div>
      <m.div
        {...rise}
        transition={{ ...rise.transition, delay: 0.05 }}
        className="flex flex-col gap-2.5 rounded-[20px] border border-line-strong bg-raised p-5"
      >
        <span className="text-[13px] font-semibold">Now: Uniswap v4</span>
        <p className="text-[13px] leading-normal text-ink-2 text-pretty">
          You pay the pool&rsquo;s own fee and price impact, through mainnet&rsquo;s router and quoter. A quote can fail, as it would on mainnet.
        </p>
      </m.div>
    </div>
  );
}

/* ---------- MEV ---------- */

/** Whether the network's live accounts are v9 or later. The page shows the rules of the version that's live. */
const isV9 = (d: SkateDeployment | undefined) => (d?.accounts?.version ?? 0) >= 9;

/** The factory's hooked-pool refusal and session-aware stock ages came with account v9. */
const mevGuards = (v9: boolean): [string, string][] => [
  ["Oracle anchor", "Planning refuses a quote more than 1.5% under the oracle. On-chain, the fill can't land more than 1.5% plus your slippage under it."],
  ["Price floor", "minHopPriceX36 sets the same limit per unit sold."],
  ["Deadline", "10 minutes. A held-back transaction can't land later."],
  ["Pool key", `Only the market's own pool: the right tokens and no hooks.${v9 ? " The factory won't guard a hooked pool either." : ""}`],
  ["Equity cap", `Every increase is capped at ${MAX_EQUITY_LOSS_BPS / 100}% of equity. Exits aren't capped.`],
  ["Hard caps", "Your account never lets a buy fill more than 5% under the oracle, or a sale more than 20%, whatever it's asked."],
  [
    "Lagging feeds",
    `Each feed has a max age, checked on-chain: a day for crypto, USDG and Earn's exchange rates. ${
      v9 ? "Stocks get 26 hours while their market is open and 100 hours while it's closed." : "Stocks get 100 hours, to cover a weekend."
    } Past it, increases wait. Exits don't need a fresh price.`,
  ],
  [
    "Weekends",
    "Stock markets keep lending while stocks are closed. Morpho prices on the last close, and skate9 accepts it too. The risk is a gap at the open.",
  ],
  [
    "Stuck prices",
    "A sale is held to the oracle price less its limit. If a price sticks far above the market, selling waits. Repaying from your wallet always works.",
  ],
  [
    "No price",
    "If a market's oracle stops answering, Portfolio still lists its positions. Repay from your wallet, or sell it all with the quote less your slippage as the only limit (not on vault markets like spUSDG).",
  ],
  ["Liquidation", "Pools can't liquidate you. Morpho prices with the oracle."],
  ["Ordering", "Robinhood Chain's sequencer is first come, first served, with no public mempool. It can also refuse or filter transactions."],
];

function CheckList({ items }: { items: readonly (readonly [string, string])[] }) {
  return (
    <m.ul {...rise} className="rounded-[20px] border border-line bg-panel px-5 py-1">
      {items.map(([k, v]) => (
        <li key={k} className="flex items-start gap-4 border-b border-line py-3.5 last:border-b-0">
          <ShieldCheck width={16} height={16} aria-hidden className="mt-0.5 shrink-0 text-up" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:gap-4">
            <span className="shrink-0 text-sm font-semibold sm:w-[140px]">{k}</span>
            <span className="text-sm leading-normal text-ink-2 text-pretty">{v}</span>
          </div>
        </li>
      ))}
    </m.ul>
  );
}

export function MevGuards({ deployment }: { deployment: SkateDeployment | undefined }) {
  return <CheckList items={mevGuards(isV9(deployment))} />;
}

const LEVERAGES = [2, 3, 5];
const SLIPPAGES = [10, 30, 100];

/** Worst-case equity loss when a swap of L× equity fills exactly at its on-chain limit, before the 2% cap. */
export function WorstCaseTable() {
  return (
    <m.div {...rise} className="overflow-hidden rounded-[20px] border border-line bg-panel">
      <table className="w-full text-sm">
        <caption className="sr-only">Worst-case equity loss by leverage and slippage</caption>
        <thead>
          <tr className="border-b border-line text-xs font-medium text-ink-3">
            <th scope="col" className="px-5 py-3 text-left font-medium">
              Slippage
            </th>
            {LEVERAGES.map((l) => (
              <th key={l} scope="col" className="px-5 py-3 text-right font-medium">
                {l}×
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {SLIPPAGES.map((s) => (
            <tr key={s} className="border-b border-line last:border-b-0">
              <th scope="row" className="num px-5 py-3 text-left font-semibold">
                {fmtPct(s / 10_000, 1)}
                {s === 30 && <span className="font-normal text-ink-3"> default</span>}
              </th>
              {LEVERAGES.map((l) => (
                <td key={l} className="num px-5 py-3 text-right text-ink-2">
                  {fmtPct(worstCaseEquityLossBps(l, { slippageBps: s }) / 10_000, 1)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </m.div>
  );
}

export function ResidualRisks() {
  const items: [string, string][] = [
    ["Reordering", "The sequencer or your RPC provider could still front-run. The limits hold either way."],
    ["Trusted oracle", "Limits are measured against the oracle, so they're only as good as its price."],
    ["Trusted chain", "Delays and exits only help while the chain includes your transactions. Its operator can refuse or filter them."],
    [
      "Trusted owner",
      "skate9 can switch the keeper, swap routers and trim contract at once, live orders included. Fills still keep to each order's limits. To leave without a price, repay from your wallet, then withdraw.",
    ],
  ];
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {items.map(([k, v], i) => (
        <m.li
          key={k}
          {...rise}
          transition={{ ...rise.transition, delay: i * 0.05 }}
          className="flex flex-col gap-2.5 rounded-tile border border-line bg-panel p-[18px]"
        >
          <Info width={18} height={18} aria-hidden className="text-ink-2" />
          <h4 className="text-[15px] font-semibold">{k}</h4>
          <p className="text-[13px] leading-normal text-ink-2 text-pretty">{v}</p>
        </m.li>
      ))}
    </ul>
  );
}

/* ---------- Accounts ---------- */

/** The account's rules: v9 changed most of them (v4 to v8 share v8's trim bounds). */
const accountRules = (v9: boolean): [string, string][] => [
  [
    "Fees",
    v9
      ? "0.1% a trade, 0.01% on Earn, rounded up. A rise waits an hour on testnet and 7 days on mainnet, a market's first fee too."
      : "0.1% a trade, 0.01% on Earn. A rise waits an hour on testnet and 7 days on mainnet.",
  ],
  [
    "Opens",
    v9
      ? "Each open names the highest fee it accepts and the highest LTV it may leave. Past either, it reverts."
      : "Each open names the highest fee it accepts. Above it, it reverts.",
  ],
  [
    "Chunk orders",
    v9
      ? "Fills must pass the price guard the order was placed under and stop at the line where trims start. A trim or liquidation that takes collateral ends the order."
      : "Fills must pass the market's price guard and stop at the order's LTV limit.",
  ],
  ...(v9
    ? ([
        [
          "Stock hours",
          "Keeper fills on stock markets pause from Saturday 00:00 to Monday 02:00 UTC, on Base from Friday 20:00 UTC, and on holidays skate9 schedules. They also stop once that holiday list runs out, and in session when a price is over 26 hours old.",
        ],
      ] as [string, string][])
    : []),
  [
    "Trims",
    v9
      ? "Start at most 3 LTV points before liquidation, repay at most a fifth of the debt per step and pay at most 2%. No skate9 fee, your own included."
      : "Start at most 10 LTV points before liquidation, repay at most half the debt per step and pay at most 3%. No skate9 fee, your own included.",
  ],
  ["Your wallet", "Your account belongs to it for good. To change wallets, close and reopen."],
  [
    "Moving on",
    v9
      ? "You can take back a newer version's permission at any time. It covers all your markets, and after a move it stays on until you do. Once skate9 stops naming that version, anyone can take it back."
      : "You can take back a newer version's permission at any time. It covers all your markets, and after a move it stays on until you do.",
  ],
  ["Exits", "Repaying from your wallet needs no price, no sale and no keeper."],
];

export function AccountRules({ deployment }: { deployment: SkateDeployment | undefined }) {
  const version = deployment?.accounts?.version;
  return (
    <>
      <CheckList items={accountRules(isV9(deployment))} />
      {version !== undefined && <p className="mt-3 text-[13px] text-ink-3">Rules for account v{version}. Older versions differ.</p>}
    </>
  );
}

/** The direct calls that close a position with no app, filled in with this network's factories. */
export function ExitCalls({ deployment }: { deployment: SkateDeployment | undefined }) {
  const accounts = deployment?.accounts;
  if (!deployment || !accounts) return null;
  // accountOf is per factory: each version's factory finds the account on that version.
  const prev = deployment.previousAccounts;
  const lines = [
    `# your account on v${accounts.version}`,
    `cast call ${accounts.factory} "accountOf(address)(address)" <wallet>`,
    ...(prev ? [`# or on v${prev.version}`, `cast call ${prev.factory} "accountOf(address)(address)" <wallet>`] : []),
    "# close: pull USDG for the debt, burn every share, send all collateral home",
    `cast send ${deployment.usdg} "approve(address,uint256)" <account> <amount>`,
    `cast send <account> "repay(((address,address,address,address,uint256),uint256,uint256,uint256))" "(<market>,<amount>,<max>,<max>)"`,
  ];
  return (
    <m.pre {...rise} className="num overflow-x-auto rounded-[20px] border border-line bg-panel p-5 text-[13px] leading-relaxed text-ink-2">
      <code>{lines.join("\n")}</code>
    </m.pre>
  );
}

/* ---------- Contracts ---------- */

export function AddressList({ deployment, chainId, explorer }: { deployment: SkateDeployment | undefined; chainId: number; explorer: string | null }) {
  const d = deployment;
  if (!d) return <p className="text-sm text-ink-3">No contracts on this network.</p>;
  const extra = testnetExtras(chainId);
  const rows: [string, string, string | null | undefined][] = [
    ["Morpho Blue", "Lending markets", d.morpho],
    ["AdaptiveCurveIrm", "Interest rates", d.irm],
    ["Oracle factory", "MorphoChainlinkOracleV2Factory", extra?.oracleFactory],
    [`Account factory v${d.accounts?.version}`, "Deploys each wallet's skate9 account", d.accounts?.factory],
    ["Account implementation", "Holds positions and chunk orders, takes skate9's fee", d.accounts?.implementation],
    [`Account factory v${d.previousAccounts?.version}`, "Previous version: positions can move from here", d.previousAccounts?.factory],
    ...d.olderAccounts.map((a): [string, string, string] => [`Account factory v${a.version}`, "Older version: close positions there", a.factory]),
    ["Vault router", "Buys and sells vault collateral for accounts", d.vaultRouter],
    ["Bundler3", "Older positions held by the wallet", d.bundler3],
    ["GeneralAdapter1", "Calls Morpho for older positions", d.generalAdapter1],
    ["PoolManager", "Uniswap v4 pools", d.uniswap.poolManager],
    ["V4Quoter", "Swap quotes", d.uniswap.v4Quoter],
    ["UniversalRouter", "Swaps, version 2.1.1", d.uniswap.universalRouter],
    ["Market maker", "Testnet only: seeds and aligns pools", d.marketMaker],
    ["USDG", "Mock loan token", d.usdg],
    ["Keeper", "Feeds, rates, pool alignment, chunks and trims", extra?.keeper],
  ];
  return (
    <m.ul {...rise} className="rounded-[20px] border border-line bg-panel px-5 py-1">
      {rows
        .filter((r): r is [string, string, string] => !!r[2])
        .map(([name, note, addr]) => (
          <li key={name} className="flex items-center gap-4 border-b border-line py-3 last:border-b-0">
            <div className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-3">
              <p className="text-sm font-semibold">{name}</p>
              <p className="text-[13px] text-ink-3 sm:truncate">{note}</p>
            </div>
            <span className="shrink-0 text-[13px] text-ink-2">
              <Addr address={addr} explorer={explorer} label={`${name} address`} />
            </span>
          </li>
        ))}
    </m.ul>
  );
}

export { SRC };
