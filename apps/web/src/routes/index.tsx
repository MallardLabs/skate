import { leverageLimits, VENUES, type MarketSnapshot, type VenueFunding } from "@skate/sdk";
import { createFileRoute, Link } from "@tanstack/react-router";
import { NetworkGate } from "../components/gates";
import { FundingUnavailable } from "../components/perps";
import { AssetMark, buttonClass, MarketStatus, Notice, Panel, Skeleton } from "../components/ui";
import { cn } from "../lib/cn";
import { cheapestFunding, loopCarryOnEquity, perpCarryOnEquity, referenceLeverage, snapBorrowApr } from "../lib/compare";
import { fmtLev, fmtPct, fmtPrice, fmtUsd } from "../lib/format";
import { isFixture, useFunding } from "../lib/funding";
import { FUNDING_ASSET, MARKET_META, sortMarkets, useNetwork, useSnapshots } from "../lib/skate";
import { useTitle } from "../lib/useTitle";

export const Route = createFileRoute("/")({ component: Markets });

const HERO_SYMBOL = "NVDA";
const HERO_LEVERAGE = 3;

function Markets() {
  useTitle("Leverage without the funding bill");
  const { status, deployment } = useNetwork();
  const snaps = useSnapshots();
  const funding = useFunding();
  const heroSnap = snaps.data?.[HERO_SYMBOL];

  return (
    <div>
      <section className="grid items-center gap-10 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] lg:gap-14">
        <div>
          <h1 className="display text-[clamp(3rem,9vw,5.75rem)] text-balance text-ink">Skate past perp funding.</h1>
          <p className="mt-6 max-w-[50ch] text-lg leading-relaxed text-ink-2 text-pretty">
            Go long NVDA, MSTR or BTC with leverage by looping a Morpho Blue loan in a single transaction. You pay
            interest on the part you borrow, not funding on your whole position.
          </p>
          <div className="mt-8 grid gap-3 sm:flex sm:flex-wrap">
            <Link to="/multiply/$symbol" params={{ symbol: HERO_SYMBOL }} className={buttonClass("primary", "lg")}>
              Open a leveraged long
            </Link>
            <Link to="/compare" className={buttonClass("secondary", "lg")}>
              Compare costs
            </Link>
          </div>
        </div>
        <Race snap={heroSnap} loading={snaps.isPending && status.kind === "ok"} funding={funding.data?.assets[FUNDING_ASSET[HERO_SYMBOL]!]} fundingError={funding.isError} fundingLoading={funding.isPending} />
      </section>

      <section className="mt-20" aria-labelledby="markets-h">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="markets-h" className="text-2xl font-bold wide">
              Markets
            </h2>
            <p className="mt-1 text-sm text-ink-2">Borrow USDG against each asset on Morpho Blue. Rates update every 15 seconds.</p>
          </div>
          {funding.isError && <FundingUnavailable compact />}
        </div>

        {status.kind !== "ok" ? (
          <NetworkGate status={status} className="mt-6" />
        ) : snaps.isError ? (
          <Notice className="mt-6" tone="danger" title="Couldn't read markets from the chain">
            The RPC didn't answer. It retries automatically every 15 seconds.
          </Notice>
        ) : (
          <MarketTable
            snaps={snaps.data ? sortMarkets(deployment!.markets).map((m) => snaps.data[m.symbol]!) : null}
            funding={funding.data?.assets}
          />
        )}
      </section>

      <HowItWorks />
    </div>
  );
}

/* ---------- Hero: the race ---------- */

function Race({
  snap,
  loading,
  funding,
  fundingError,
  fundingLoading,
}: {
  snap: MarketSnapshot | undefined;
  loading: boolean;
  funding: VenueFunding[] | undefined;
  fundingError: boolean;
  fundingLoading: boolean;
}) {
  const skate = snap ? loopCarryOnEquity(snapBorrowApr(snap), HERO_LEVERAGE) : null;
  const venues = (funding ?? [])
    .map((f) => ({ f, apr: f.apr30d ?? f.apr7d ?? f.currentApr }))
    .filter((x): x is { f: VenueFunding; apr: number } => x.apr !== null)
    .map((x) => ({ name: VENUES[x.f.venue]?.name ?? x.f.venue, cost: perpCarryOnEquity(x.apr, HERO_LEVERAGE) }))
    .sort((a, b) => a.cost - b.cost);
  const cheapest = venues[0];
  // Floor the scale so a lone Skate bar (funding feed down) doesn't read as "100%".
  const scale = Math.max(skate ?? 0, ...venues.map((v) => v.cost), 0.25);

  return (
    <Panel className="p-5 sm:p-7" aria-labelledby="race-h">
      <h2 id="race-h" className="text-[15px] font-semibold text-ink-2">
        Yearly cost of a 3× NVDA long, as a share of your money
      </h2>
      <p className="mt-3 text-xl leading-snug font-semibold wide text-balance text-ink sm:text-2xl" aria-live="polite">
        {skate === null || !cheapest ? (
          loading || fundingLoading ? (
            <Skeleton className="h-8 w-4/5" />
          ) : skate !== null ? (
            <>About {fmtPct(skate, 1)} a year on Skate.</>
          ) : (
            <>Perps charge funding on your whole position, every hour.</>
          )
        ) : (
          <>
            About <span className="num text-blue">{fmtPct(skate, 1)}</span> a year on Skate, versus{" "}
            <span className="num">{fmtPct(cheapest.cost, 1)}</span> in funding on the cheapest perp.
          </>
        )}
      </p>

      <ol className="mt-6" aria-label="Cost per venue">
        <Lane name="Skate" cost={skate} scale={scale} highlight loading={loading} />
        {venues.map((v, i) => (
          <Lane key={v.name} name={v.name} cost={v.cost} scale={scale} delay={i + 1} />
        ))}
        {fundingLoading &&
          Array.from({ length: 4 }, (_, i) => <Lane key={i} name="" cost={null} scale={1} loading />)}
      </ol>

      {fundingError && <FundingUnavailable className="mt-4" />}
      <p className="mt-4 text-xs text-ink-3 text-pretty">
        Skate: live Morpho borrow rate on the 2× you borrow. Perps: 30-day average funding on the full 3× position.
        Excludes trading fees{isFixture ? ". Funding shown is sample data in this dev build" : ""}.
      </p>
    </Panel>
  );
}

function Lane({
  name,
  cost,
  scale,
  highlight,
  loading,
  delay = 0,
}: {
  name: string;
  cost: number | null;
  scale: number;
  highlight?: boolean;
  loading?: boolean;
  delay?: number;
}) {
  return (
    <li className="grid grid-cols-[6.5rem_minmax(0,1fr)_4.25rem] items-center gap-3 border-b border-dashed border-line py-2.5 first:border-t sm:grid-cols-[7.5rem_minmax(0,1fr)_4.5rem]">
      <span className={cn("truncate text-sm", highlight ? "font-bold wide text-ink" : "text-ink-2")}>
        {name || <Skeleton className="h-4 w-16" />}
      </span>
      <span className="relative h-3">
        {cost !== null ? (
          <span
            className={cn("lane-bar absolute inset-y-0 left-0 rounded-full", highlight ? "bg-blue" : "bg-ink-3/45")}
            style={{ width: `${Math.max((Math.max(cost, 0) / scale) * 100, 1.5)}%`, animationDelay: `${delay * 70}ms` }}
          />
        ) : loading ? (
          <Skeleton className="h-3 w-2/3 rounded-full" />
        ) : null}
      </span>
      <span className={cn("num text-right text-sm", highlight ? "font-semibold text-blue" : "text-ink")}>
        {cost === null ? (loading ? "" : "—") : `${fmtPct(cost, 1)}`}
      </span>
    </li>
  );
}

/* ---------- Market table ---------- */

const COLS = "md:grid-cols-[minmax(0,1.6fr)_repeat(5,minmax(0,1fr))_minmax(0,1.15fr)_auto]";

function MarketTable({
  snaps,
  funding,
}: {
  snaps: MarketSnapshot[] | null;
  funding: Record<string, VenueFunding[]> | undefined;
}) {
  return (
    <div className="mt-6">
      <div aria-hidden className={cn("hidden gap-4 px-5 pb-2 text-xs text-ink-3 md:grid", COLS)}>
        <span>Asset</span>
        <span className="text-right">Price</span>
        <span className="text-right">Borrow APY</span>
        <span className="text-right">Max leverage</span>
        <span className="text-right">Available</span>
        <span className="text-right">Cheapest perp</span>
        <span className="text-right">Skate saves</span>
        <span className="w-24" />
      </div>
      <ul className="space-y-3">
        {snaps
          ? snaps.map((s) => <MarketRow key={s.market.symbol} snap={s} funding={funding?.[FUNDING_ASSET[s.market.symbol] ?? ""]} />)
          : Array.from({ length: 3 }, (_, i) => (
              <li key={i}>
                <Panel as="div" className="p-5">
                  <div className="flex items-center gap-3">
                    <Skeleton className="size-10 rounded-full" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-24" />
                      <Skeleton className="h-3 w-40" />
                    </div>
                  </div>
                </Panel>
              </li>
            ))}
      </ul>
    </div>
  );
}

function MarketRow({ snap, funding }: { snap: MarketSnapshot; funding: VenueFunding[] | undefined }) {
  const m = snap.market;
  const meta = MARKET_META[m.symbol] ?? { name: m.symbol, kind: "crypto" as const };
  const limits = leverageLimits(m.params.lltv);
  const lev = referenceLeverage(limits.recommendedMax);
  const best = cheapestFunding(funding);
  const savings = best ? perpCarryOnEquity(best.apr, lev) - loopCarryOnEquity(snapBorrowApr(snap), lev) : null;
  const liquidityUsd = Number(snap.liquidity) / 1e6;

  return (
    <li>
      <Panel as="article" className={cn("grid grid-cols-2 gap-x-4 gap-y-4 p-5 md:items-center md:gap-y-0 md:py-4", COLS)} aria-label={`${m.symbol} market`}>
        <div className="col-span-2 flex items-center gap-3 md:col-span-1">
          <AssetMark symbol={m.symbol} kind={meta.kind} />
          <div className="min-w-0">
            <h3 className="font-bold wide">{m.symbol}</h3>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
              <span className="truncate">{meta.name}</span>
              <MarketStatus stale={snap.priceStale} kind={meta.kind} />
            </div>
          </div>
        </div>
        <Cell label="Price" value={fmtPrice(snap.priceUsd)} />
        <Cell label="Borrow APY" value={fmtPct(snap.borrowApy)} />
        <Cell label="Max leverage" value={fmtLev(limits.recommendedMax, 1)} sub={`Liquidation at ${fmtLev(limits.max, 1)}`} />
        <Cell label="Available to borrow" value={fmtUsd(liquidityUsd, { compact: true })} sub="USDG" />
        <Cell
          label="Cheapest perp, 30d funding"
          value={best ? fmtPct(best.apr) : "—"}
          sub={best ? VENUES[best.row.venue]?.name : "Feed unavailable"}
        />
        <Cell
          label={`Skate saves at ${fmtLev(lev, 1)}`}
          value={savings === null ? "—" : `${fmtPct(Math.abs(savings), 1)} a year`}
          sub={savings === null ? "Needs funding data" : savings >= 0 ? `at ${fmtLev(lev, 1)} on equity` : "Perps cheaper right now"}
          tone={savings === null ? undefined : savings >= 0 ? "good" : "warn"}
        />
        <div className="col-span-2 md:col-span-1 md:justify-self-end">
          <Link
            to="/multiply/$symbol"
            params={{ symbol: m.symbol }}
            className={buttonClass("primary", "md", "w-full md:w-24")}
            aria-label={`Multiply ${m.symbol}`}
          >
            Multiply
          </Link>
        </div>
      </Panel>
    </li>
  );
}

function Cell({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: "good" | "warn";
}) {
  return (
    <dl className="min-w-0 md:text-right">
      <dt className="text-xs text-ink-3 md:sr-only">{label}</dt>
      <dd className={cn("num mt-0.5 text-[15px] md:mt-0", tone === "good" && "font-semibold text-blue", tone === "warn" && "text-amber")}>
        {value}
      </dd>
      {sub && <dd className="mt-0.5 truncate text-xs text-ink-3">{sub}</dd>}
    </dl>
  );
}

/* ---------- How it works ---------- */

function HowItWorks() {
  const steps = [
    ["Deposit", "Your NVDA, MSTR, cbBTC or USDG goes in as collateral on Morpho Blue."],
    ["Borrow", "Skate borrows USDG against it, up to the leverage you pick."],
    ["Swap and re-deposit", "The USDG is swapped into more of the asset and added to your collateral."],
  ] as const;
  return (
    <section className="mt-20" aria-labelledby="how-h">
      <h2 id="how-h" className="text-2xl font-bold wide">
        One transaction, three moves
      </h2>
      <p className="mt-1 max-w-[62ch] text-sm text-ink-2 text-pretty">
        Morpho's Bundler3 runs every step atomically: it either all lands or none of it does. Closing runs the same loop
        in reverse.
      </p>
      <ol className="mt-6 grid gap-3 md:grid-cols-3">
        {steps.map(([t, d], i) => (
          <li key={t} className="relative rounded-panel border border-line p-5">
            <span className="num text-sm text-blue">{i + 1}</span>
            <h3 className="mt-2 font-semibold wide">{t}</h3>
            <p className="mt-1 text-sm text-ink-2 text-pretty">{d}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
