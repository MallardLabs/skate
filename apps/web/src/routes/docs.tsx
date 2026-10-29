import { fundingFor, type FundingBasis } from "@skate/sdk";
import { createFileRoute, Link } from "@tanstack/react-router";
import { m } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { MatchboxCredit } from "../components/brand";
import {
  ContractTable,
  CostCards,
  Faq,
  FlowDiagram,
  ProtectionList,
  RiskCards,
  Section,
  type DocsNumbers,
} from "../components/docs/DocsSections";
import { LiquidationExplained } from "../components/docs/LiquidationExplained";
import { Simulator } from "../components/docs/Simulator";
import { cn } from "../lib/cn";
import { snapBorrowApr } from "../lib/compare";
import { useFunding, usableVenues } from "../lib/funding";
import { useNetwork, useSnapshots } from "../lib/skate";
import { useTitle } from "../lib/useTitle";
import { chains } from "../lib/wagmi";

export const Route = createFileRoute("/docs")({ component: Docs });

const SECTIONS = [
  { id: "how", label: "How it works" },
  { id: "try", label: "Try it" },
  { id: "liquidation", label: "Liquidation" },
  { id: "cheaper", label: "Why it's cheaper" },
  { id: "risks", label: "Risks" },
  { id: "protections", label: "Protections" },
  { id: "contracts", label: "Contracts" },
  { id: "faq", label: "FAQ" },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

/** Example figures from the design, used until live NVDA data arrives. */
const EXAMPLE = { borrowApr: 0.064, fundingApr: 0.081, nvdaPrice: 181.92, lltv: 0.77 };

function useDocsNumbers(): DocsNumbers {
  const { deployment } = useNetwork();
  const snaps = useSnapshots();
  const funding = useFunding();
  const market = deployment?.markets.find((mk) => mk.symbol === "NVDA");
  const snap = snaps.data?.NVDA;
  return useMemo(() => {
    const lltv = market ? Number(market.params.lltv) / 1e18 : EXAMPLE.lltv;
    // 3× where the market allows comfortably, else 2×.
    const leverage = 1 / (1 - lltv) >= 3.3 ? 3 : 2;
    const borrow = snap ? snapBorrowApr(snap) : null;
    // A year's hold, like the Trade headline: each venue's forecast for the year, else its 30-day average.
    const bases = usableVenues(funding.data?.assets.NVDA)
      .map((f) => fundingFor(f, 365))
      .filter((b): b is FundingBasis => b !== null && Number.isFinite(b.rate));
    const rates = bases.map((b) => b.rate).sort((a, b) => a - b);
    const mid = rates.length ? (rates[(rates.length - 1) >> 1]! + rates[rates.length >> 1]!) / 2 : null;
    const live = borrow !== null && mid !== null;
    const forecasts = bases.filter((b) => b.source === "forecast").length;
    return {
      leverage,
      lltv,
      borrowApr: live ? borrow : EXAMPLE.borrowApr,
      fundingApr: live ? mid : EXAMPLE.fundingApr,
      fundingBasis: forecasts === 0 ? "trailing" : forecasts === bases.length ? "forecast" : "mixed",
      live,
      nvdaPrice: snap && snap.priceUsd > 0 ? snap.priceUsd : EXAMPLE.nvdaPrice,
    };
  }, [market, snap, funding.data]);
}

/** The section whose top has passed a line under the header. */
function useScrollSpy(ids: readonly SectionId[]) {
  const [active, setActive] = useState<SectionId>(ids[0]!);
  const lockUntil = useRef(0);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      if (Date.now() < lockUntil.current) return;
      // The trigger line sits under the header, then slides down over the last half-screen of scroll so the short
      // sections at the end can still become active.
      const vh = window.innerHeight;
      const remaining = document.documentElement.scrollHeight - (vh + window.scrollY);
      const line = 160 + Math.max(0, 1 - remaining / (vh * 0.5)) * vh * 0.45;
      let current = ids[0]!;
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top - line <= 0) current = id;
      }
      setActive(current);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [ids]);

  // A click jumps there and holds the highlight while the smooth scroll runs.
  const jump = useCallback((id: SectionId) => {
    const el = document.getElementById(id);
    if (!el) return;
    lockUntil.current = Date.now() + 900;
    setActive(id);
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    el.focus({ preventScroll: true });
  }, []);
  return { active, jump };
}

const IDS = SECTIONS.map((s) => s.id);

function Docs() {
  useTitle("Docs");
  const { deployment, chainId } = useNetwork();
  const n = useDocsNumbers();
  const { active, jump } = useScrollSpy(IDS);
  const explorer = chains.find((c) => c.id === chainId)?.blockExplorers?.default.url ?? null;

  // Honour a #section in the URL on first load.
  useEffect(() => {
    const id = location.hash.slice(1);
    if (IDS.includes(id as SectionId)) document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, []);

  const onNav = (id: SectionId) => (e: MouseEvent) => {
    e.preventDefault();
    jump(id);
  };

  return (
    <div className="mx-auto w-full max-w-[1080px] sm:pt-4 lg:grid lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-16 lg:pt-8">
      <SideNav active={active} onNav={onNav} />
      <ChipNav active={active} onNav={onNav} />

      <article className="flex min-w-0 flex-col gap-14 pt-4 pb-10 lg:pt-0">
        <div id="how" tabIndex={-1} className="flex scroll-mt-32 flex-col gap-14 outline-none lg:scroll-mt-28">
          <header className="flex flex-col gap-3">
            <h1 className="display text-[30px] tracking-[-0.04em] sm:text-[40px]">How skate9 works</h1>
            <p className="text-[17px] leading-normal text-ink-2 text-pretty sm:text-lg">
              Leveraged longs on Robinhood Chain, in one transaction, for less than perp funding.
            </p>
          </header>
          <Section id="one-transaction" title="One transaction">
            <FlowDiagram n={n} />
            <p className="mt-[18px] text-[15px] leading-relaxed text-ink-2 text-pretty">
              No loops and no flash loan. Morpho credits the collateral before the borrow, so one swap reaches your leverage.
            </p>
          </Section>
        </div>

        <Section id="try" title="Try it" lede="Set a deposit and leverage, then move the price.">
          <Simulator />
        </Section>

        <Section
          id="liquidation"
          title="Liquidation, explained"
          lede="A perp liquidates when your margin falls under a small maintenance margin, about 0.5–3% of the position. Morpho liquidates when your debt passes a set share of your collateral's value, the LLTV. So at the same leverage, skate9's cushion is smaller."
        >
          <LiquidationExplained />
        </Section>

        <Section id="cheaper" title="Why it's cheaper" lede="You pay interest only on what you borrow. Perps charge funding on the whole position.">
          <CostCards n={n} />
        </Section>

        <Section id="risks" title="Risks">
          <RiskCards n={n} />
        </Section>

        <Section id="protections" title="Protections" lede="Every swap is bounded. A worse fill reverts the whole bundle.">
          <ProtectionList />
        </Section>

        <Section
          id="contracts"
          title="Contracts"
          lede="skate9 adds your account, its factory and a vault router. The rest is Morpho and Uniswap, unmodified, plus testnet mocks."
        >
          <ContractTable deployment={deployment} explorer={explorer} />
        </Section>

        <Section id="faq" title="FAQ">
          <Faq />
          <p className="mt-6 text-[13px] text-ink-3">
            Using skate9 means accepting the{" "}
            <Link to="/terms" className="text-ink-2 underline decoration-line-strong underline-offset-2 hover:text-ink">
              Terms
            </Link>{" "}
            and{" "}
            <Link to="/privacy" className="text-ink-2 underline decoration-line-strong underline-offset-2 hover:text-ink">
              Privacy
            </Link>{" "}
            notes.
          </p>
        </Section>

        <div className="mt-6 flex flex-col items-center gap-6">
          <Link to="/docs/advanced" className="text-[13px] font-medium text-ink-3 transition-colors hover:text-ink">
            Advanced: markets, rates, funding, pools, MEV and accounts →
          </Link>
          <MatchboxCredit />
        </div>
      </article>
    </div>
  );
}

type NavProps = { active: SectionId; onNav: (id: SectionId) => (e: MouseEvent) => void };

function SideNav({ active, onNav }: NavProps) {
  return (
    <nav aria-label="On this page" className="hidden self-start lg:sticky lg:top-24 lg:block">
      <p className="pt-2 pb-0.5 text-xs font-semibold tracking-[0.08em] text-ink-3">Docs</p>
      <ul className="flex flex-col gap-0.5">
        {SECTIONS.map((s) => {
          const on = s.id === active;
          return (
            <li key={s.id}>
              <a
                href={`#${s.id}`}
                onClick={onNav(s.id)}
                aria-current={on ? "location" : undefined}
                className={cn(
                  "relative flex h-9 items-center gap-2.5 rounded-[10px] px-3 text-sm transition-colors",
                  on ? "font-semibold text-ink" : "font-medium text-ink-2 hover:text-ink",
                )}
              >
                {on && (
                  <m.span
                    layoutId="docs-nav"
                    aria-hidden
                    className="absolute inset-0 rounded-[10px] bg-raised"
                    transition={{ type: "spring", stiffness: 500, damping: 40 }}
                  />
                )}
                {on && <m.span layoutId="docs-nav-bar" aria-hidden className="relative h-3.5 w-0.5 rounded-full bg-ink" />}
                <span className="relative">{s.label}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Phones and tablets: the same links as a sticky row of chips under the header. */
function ChipNav({ active, onNav }: NavProps) {
  const row = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const el = row.current;
    const chip = el?.querySelector<HTMLElement>(`[data-id="${active}"]`);
    if (!el || !chip) return;
    const left = chip.offsetLeft - 12;
    const right = chip.offsetLeft + chip.offsetWidth + 12;
    if (left < el.scrollLeft || right > el.scrollLeft + el.clientWidth) el.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
  }, [active]);
  return (
    <nav
      aria-label="On this page"
      className={cn(
        "sticky top-16 z-10 -mx-3 bg-void/85 backdrop-blur-md sm:top-20 sm:-mx-8 lg:hidden",
      )}
    >
      <ul ref={row} className="flex gap-1 overflow-x-auto px-3 py-2 [scrollbar-width:none] sm:px-8 [&::-webkit-scrollbar]:hidden">
        {SECTIONS.map((s) => {
          const on = s.id === active;
          return (
            <li key={s.id} className="shrink-0">
              <a
                href={`#${s.id}`}
                data-id={s.id}
                onClick={onNav(s.id)}
                aria-current={on ? "location" : undefined}
                className={cn(
                  "flex h-8 items-center rounded-full border px-3.5 text-[13px] font-semibold whitespace-nowrap transition-colors",
                  on ? "border-line-strong bg-chip text-ink" : "border-transparent text-ink-2 hover:text-ink",
                )}
              >
                {s.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
