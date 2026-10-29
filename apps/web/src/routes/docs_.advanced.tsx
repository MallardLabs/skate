import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, type MouseEvent } from "react";
import {
  AccountRules,
  AddressList,
  ExitCalls,
  FundingLimits,
  FundingMethod,
  KeeperBounds,
  MarketCards,
  MevGuards,
  PoolTable,
  RateTable,
  ResidualRisks,
  SRC,
  SwapFlow,
  SwapperCompare,
  TargetCards,
  useRateStatus,
  WorstCaseTable,
  YieldAndCaveat,
} from "../components/docs/AdvancedSections";
import { Section } from "../components/docs/DocsSections";
import { cn } from "../lib/cn";
import { MAX_EQUITY_LOSS_BPS, sortMarkets, useNetwork, useSnapshots } from "../lib/skate";
import { useTitle } from "../lib/useTitle";
import { chains } from "../lib/wagmi";

/** Docs, the details: markets, rates, funding, pools, MEV and accounts. Linked only from the end of /docs. */
export const Route = createFileRoute("/docs_/advanced")({ component: Advanced });

const SECTIONS = [
  { id: "markets", label: "Markets" },
  { id: "rates", label: "Rates" },
  { id: "funding", label: "Funding" },
  { id: "uniswap", label: "Uniswap v4" },
  { id: "mev", label: "MEV" },
  { id: "accounts", label: "Accounts" },
  { id: "addresses", label: "Contracts" },
] as const;

const linkClass = "underline decoration-line-strong underline-offset-2 transition-colors hover:text-ink hover:decoration-ink";

function jump(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  el.focus({ preventScroll: true });
  history.replaceState(history.state, "", `#${id}`);
}

const onNav = (id: string) => (e: MouseEvent) => {
  e.preventDefault();
  jump(id);
};

function BackLink({ className }: { className?: string }) {
  return (
    <Link to="/docs" className={cn("inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-3 transition-colors hover:text-ink", className)}>
      <ArrowLeft width={14} height={14} aria-hidden />
      Docs
    </Link>
  );
}

function Advanced() {
  useTitle("Advanced");
  const { deployment, chainId } = useNetwork();
  const snaps = useSnapshots();
  const rates = useRateStatus();
  const explorer = chains.find((c) => c.id === chainId)?.blockExplorers?.default.url ?? null;
  const markets = deployment ? sortMarkets(deployment.markets) : [];

  // Honour a #section in the URL on first load.
  useEffect(() => {
    const id = location.hash.slice(1);
    if (SECTIONS.some((s) => s.id === id)) document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, []);

  return (
    <div className="mx-auto w-full max-w-[1080px] sm:pt-4 lg:grid lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-16 lg:pt-8">
      <nav aria-label="On this page" className="hidden self-start lg:sticky lg:top-24 lg:block">
        <BackLink className="h-9 px-3" />
        <p className="px-3 pt-4 pb-0.5 text-xs font-semibold tracking-[0.08em] text-ink-3">Advanced</p>
        <ul className="flex flex-col gap-0.5">
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <a
                href={`#${s.id}`}
                onClick={onNav(s.id)}
                className="flex h-9 items-center rounded-[10px] px-3 text-sm font-medium text-ink-2 transition-colors hover:bg-raised hover:text-ink"
              >
                {s.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <article className="flex min-w-0 flex-col gap-14 pt-4 pb-10 lg:pt-0">
        <header className="flex flex-col gap-3">
          <BackLink className="self-start lg:hidden" />
          <h1 className="display text-[30px] tracking-[-0.04em] sm:text-[40px]">Advanced</h1>
          <p className="text-[17px] leading-normal text-ink-2 text-pretty sm:text-lg">
            Markets, rates, funding, pools, MEV and accounts. Live from Robinhood Chain testnet.
          </p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-[13px] font-medium text-ink-3 lg:hidden">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a href={`#${s.id}`} onClick={onNav(s.id)} className="transition-colors hover:text-ink">
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </header>

        <Section
          id="markets"
          title="Markets"
          lede="Each market lends USDG against one collateral on Morpho Blue. Prices are Chainlink's mainnet answers, copied to testnet by a keeper."
        >
          <MarketCards deployment={deployment} snaps={snaps.data} explorer={explorer} />
          <p className="mt-3 text-[13px] text-ink-3">
            Max leverage is skate9&rsquo;s cap, 5 LTV points under Morpho&rsquo;s limit. Stocks trade 24/5, Sunday 8pm to Friday 8pm ET.
          </p>
        </Section>

        <Section
          id="rates"
          title="Rates and how we set them"
          lede="Testnet has no real borrowers. So a keeper borrows or repays from its own Morpho position to hold each market's borrow APY at a mainnet target."
        >
          <RateTable markets={markets} snaps={snaps.data} rates={rates.data} />
          <p className="mt-3 text-[13px] leading-normal text-ink-3 text-pretty">
            {rates.isError ? "The keeper can't be reached, so targets are the configured ones. " : ""}
            Morpho&rsquo;s{" "}
            <a href={SRC.morphoIrm} target="_blank" rel="noreferrer noopener" className={linkClass}>
              AdaptiveCurveIrm
              <span className="sr-only"> (opens in a new tab)</span>
            </a>{" "}
            charges its rate at target at 90% utilization, a quarter of it when idle and 4× when full. That rate drifts toward the target
            over weeks, so until it gets there the keeper holds utilization a little above 90%.
          </p>

          <h3 className="mt-8 text-[15px] font-semibold">Why these targets</h3>
          <p className="mt-1.5 mb-3 text-[13px] text-ink-3">Mainnet 30-day averages for comparable markets, read on October 12, 2026.</p>
          <TargetCards markets={markets} />

          <div className="mt-3">
            <YieldAndCaveat />
          </div>

          <h3 className="mt-8 mb-3 text-[15px] font-semibold">The keeper&rsquo;s limits</h3>
          <KeeperBounds />
          <p className="mt-3 text-[13px] text-ink-3">
            It runs every minute, and only trades when users or time move a rate off target.
          </p>
        </Section>

        <Section id="funding" title="Funding forecasts" lede="Perp costs use each venue's expected funding over your hold, not today's rate.">
          <FundingMethod />
          <h3 className="mt-8 mb-3 text-[15px] font-semibold">Limits</h3>
          <FundingLimits />
        </Section>

        <Section
          id="uniswap"
          title="Uniswap v4"
          lede="Every long and every loop is one transaction. Its swap goes through Uniswap v4, priced by the official V4Quoter."
        >
          <SwapFlow />
          <p className="mt-[18px] text-[15px] leading-relaxed text-ink-2 text-pretty">
            Testnet uses{" "}
            <a href={SRC.uniswapDeployments} target="_blank" rel="noreferrer noopener" className={linkClass}>
              Uniswap&rsquo;s own v4 contracts
              <span className="sr-only"> (opens in a new tab)</span>
            </a>{" "}
            on Robinhood Chain, at the same addresses as mainnet. Each market has one collateral/USDG pool, with mainnet&rsquo;s fee tier.
          </p>

          <div className="mt-[18px]">
            <PoolTable markets={markets} snaps={snaps.data} />
          </div>
          <p className="mt-3 text-[13px] leading-normal text-ink-3 text-pretty">
            Liquidity is full range, deep enough that price impact matches mainnet&rsquo;s concentrated pools. $10k buy is the live
            all-in cost against the oracle, fee included.
          </p>

          <h3 className="mt-8 text-[15px] font-semibold">Kept at the oracle price</h3>
          <p className="mt-1.5 text-[15px] leading-relaxed text-ink-2 text-pretty">
            A market-maker contract stands in for mainnet&rsquo;s arbitrageurs. Once a pool drifts more than 0.1% from its oracle,
            anyone can call <code className="num text-[13px] text-ink">alignAll</code> to swap it back. The keeper does, every minute. It
            only ever moves a pool toward the oracle.
          </p>
          <div className="mt-[18px]">
            <SwapperCompare />
          </div>
        </Section>

        <Section
          id="mev"
          title="MEV and sandwiches"
          lede="The swap is the only part of a bundle a searcher can trade against. Its limits come from the Morpho oracle, not the pool. A worse fill reverts the whole bundle."
        >
          <MevGuards deployment={deployment} />

          <h3 className="mt-8 text-[15px] font-semibold">Worst case</h3>
          <p className="mt-1.5 mb-3 text-[13px] leading-normal text-ink-3 text-pretty">
            Equity lost if a swap of L× your equity fills exactly at its limit, as when opening from USDG. A sandwich after you sign can take
            at most your slippage; this is the full bound, a pushed pool included.
          </p>
          <WorstCaseTable />
          <p className="mt-3 text-[13px] leading-normal text-ink-3 text-pretty">
            Increases never risk more than {MAX_EQUITY_LOSS_BPS / 100}% of equity: skate9 tightens the on-chain limit to fit, or refuses. Exits keep the full bound. Foundry
            tests in <code className="num text-ink-2">SkateMev.t.sol</code> sandwich real bundles: an attacker can push a fill to its
            minimum, and 1% more reverts.
          </p>

          <h3 className="mt-8 mb-3 text-[15px] font-semibold">What&rsquo;s left</h3>
          <ResidualRisks />
        </Section>

        <Section
          id="accounts"
          title="Your skate9 account"
          lede="One contract per wallet holds your positions in Morpho. Only your wallet can act through it, and what it withdraws goes to your wallet."
        >
          <AccountRules deployment={deployment} />

          <h3 className="mt-8 text-[15px] font-semibold">Exit without skate9</h3>
          <p className="mt-1.5 mb-3 text-[13px] leading-normal text-ink-3 text-pretty">
            Every exit works without this app. From your wallet, call your account directly: <code className="num text-ink-2">repay</code>,{" "}
            <code className="num text-ink-2">reduce</code>, <code className="num text-ink-2">cancelOrder</code>,{" "}
            <code className="num text-ink-2">setTrims</code>, <code className="num text-ink-2">revokeSuccessor</code> or{" "}
            <code className="num text-ink-2">sweep</code>. A full close from your wallet:
          </p>
          <ExitCalls deployment={deployment} />
          <p className="mt-3 text-[13px] leading-normal text-ink-3 text-pretty">
            <code className="num text-ink-2">&lt;market&gt;</code> is the market&rsquo;s five Morpho parameters, from Morpho&rsquo;s{" "}
            <code className="num text-ink-2">idToMarketParams</code> with its market id. If your account can&rsquo;t receive USDG, repay
            its debt on Morpho directly, then withdraw. On an older version, use that version&rsquo;s factory from{" "}
            <a href="#addresses" onClick={onNav("addresses")} className={linkClass}>
              Contracts
            </a>
            .
          </p>
        </Section>

        <Section id="addresses" title="Contracts" lede="Robinhood Chain testnet. Morpho and Uniswap contracts are unmodified.">
          <AddressList deployment={deployment} chainId={chainId} explorer={explorer} />
        </Section>
      </article>
    </div>
  );
}
