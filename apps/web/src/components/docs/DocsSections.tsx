import type { SkateDeployment } from "@skate/sdk";
import {
  ChevronDown,
  ChevronRight,
  Clock3,
  FlaskConical,
  Landmark,
  Layers,
  Repeat,
  ShieldCheck,
  TriangleAlert,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useId, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { shortAddr } from "../../lib/format";
import { sortMarkets } from "../../lib/skate";

/** Figures the copy quotes: live from the NVDA market and funding feed where available. */
export interface DocsNumbers {
  leverage: number;
  /** NVDA market LLTV as a fraction. */
  lltv: number;
  borrowApr: number;
  fundingApr: number;
  /** Whether fundingApr's venues quote a forecast for a year, a trailing average, or some of each. */
  fundingBasis: "forecast" | "trailing" | "mixed";
  live: boolean;
  nvdaPrice: number;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const usd0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export function Section({ id, title, lede, children }: { id: string; title: string; lede?: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} tabIndex={-1} className="scroll-mt-32 outline-none lg:scroll-mt-28">
      <h2 id={`${id}-h`} className="text-[22px] font-semibold tracking-[-0.02em]">
        {title}
      </h2>
      {lede && <p className="mt-[18px] text-[15px] leading-relaxed text-ink-2 text-pretty">{lede}</p>}
      <div className="mt-[18px]">{children}</div>
    </section>
  );
}

/* ---------- One transaction ---------- */

export function FlowDiagram({ n }: { n: DocsNumbers }) {
  const equity = 1000;
  const borrow = equity * (n.leverage - 1);
  const steps: { icon: LucideIcon; title: string; sub: string }[] = [
    { icon: Wallet, title: "Deposit", sub: `${usd0.format(equity)} USDG` },
    { icon: Landmark, title: "Borrow", sub: `${usd0.format(borrow)} USDG` },
    { icon: Repeat, title: "Swap", sub: `→ ${((equity + borrow) / n.nvdaPrice).toFixed(2)} NVDA` },
    { icon: Layers, title: "Supply", sub: "as collateral" },
  ];
  return (
    <div className="rounded-[24px] border border-line bg-panel p-4 sm:p-6">
      <ol className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:gap-2.5">
        {steps.map((s, i) => (
          <m.li
            key={s.title}
            initial={{ opacity: 0, y: 8 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-40px" }}
            transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1], delay: i * 0.06 }}
            className="flex min-w-0 items-center gap-2.5 sm:flex-1"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-2.5 rounded-2xl bg-raised p-4">
              <span aria-hidden className="flex size-8 items-center justify-center rounded-[10px] bg-chip">
                <s.icon width={16} height={16} />
              </span>
              <span className="text-[15px] font-semibold">
                <span className="sr-only">{i + 1}. </span>
                {s.title}
              </span>
              <span className="num truncate text-[13px] font-medium text-ink-3">{s.sub}</span>
            </div>
            {i < steps.length - 1 && <ChevronRight width={16} height={16} aria-hidden className="hidden shrink-0 text-ink-3 sm:block" />}
          </m.li>
        ))}
      </ol>
      <div className="mt-3.5 flex items-center gap-3">
        <span aria-hidden className="h-px flex-1 bg-line-strong" />
        <span className="text-xs font-semibold whitespace-nowrap text-ink-2">One transaction, all or nothing</span>
        <span aria-hidden className="h-px flex-1 bg-line-strong" />
      </div>
    </div>
  );
}

/* ---------- Why it's cheaper ---------- */

const FUNDING_CAPTION: Record<DocsNumbers["fundingBasis"], string> = {
  forecast: "Live NVDA rates. Funding is the median venue's forecast for a year.",
  mixed: "Live NVDA rates. Funding is the median venue's forecast for a year, or its 30-day average.",
  trailing: "Live NVDA rates, funding as the median across venues.",
};

export function CostCards({ n }: { n: DocsNumbers }) {
  const L = n.leverage;
  const breakEven = (n.fundingApr * L) / (L - 1);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-2.5 rounded-[20px] border border-line-strong bg-raised p-5">
          <span className="text-[13px] font-semibold">skate9</span>
          <span className="display text-xl tracking-[-0.025em]">Borrow rate × (L − 1)</span>
          <span className="num text-[13px] font-medium text-up">
            {pct(n.borrowApr)} × {L - 1} = {pct(n.borrowApr * (L - 1))} a year at {L}×
          </span>
        </div>
        <div className="flex flex-col gap-2.5 rounded-[20px] border border-line bg-panel p-5">
          <span className="text-[13px] font-semibold text-ink-2">Perps</span>
          <span className="display text-xl tracking-[-0.025em]">Funding × L</span>
          <span className="num text-[13px] font-medium text-ink-3">
            {pct(n.fundingApr)} × {L} = {pct(n.fundingApr * L)} a year at {L}×
          </span>
        </div>
      </div>
      <p className="mt-3 text-[13px] text-ink-3">
        {n.live ? FUNDING_CAPTION[n.fundingBasis] : "Example rates."} Break-even borrow at {L}×: {pct(breakEven)}.
      </p>
    </>
  );
}

/* ---------- Risks ---------- */

export function RiskCards({ n }: { n: DocsNumbers }) {
  const L = n.leverage;
  const drop = Math.max(0, 1 - (L - 1) / (L * n.lltv));
  const cards: { icon: LucideIcon; title: string; body: string; danger: boolean }[] = [
    { icon: TriangleAlert, title: "Liquidation", body: `At ${L}×, a ${Math.round(drop * 100)}% drop in NVDA liquidates you.`, danger: true },
    { icon: Clock3, title: "Price gaps", body: "Stocks can jump at the open, past your liquidation price.", danger: true },
    { icon: FlaskConical, title: "Testnet", body: "Mock tokens. Not financial advice.", danger: false },
  ];
  return (
    <ul className="grid gap-3 sm:grid-cols-3">
      {cards.map((c) => (
        <li
          key={c.title}
          className={cn(
            "flex flex-col gap-2.5 rounded-tile border p-[18px]",
            c.danger ? "border-down/20 bg-down/5" : "border-line bg-panel",
          )}
        >
          <c.icon width={18} height={18} aria-hidden className={c.danger ? "text-down" : "text-ink-2"} />
          <h3 className="text-[15px] font-semibold">{c.title}</h3>
          <p className="text-[13px] leading-normal text-ink-2 text-pretty">{c.body}</p>
        </li>
      ))}
    </ul>
  );
}

/* ---------- Protections ---------- */

const PROTECTIONS = [
  ["Oracle check", "Won't plan a swap more than 1.5% off the oracle."],
  ["Slippage limit", "0.1–1%, tighter at high leverage."],
  ["Price floor", "On-chain minimum price per hop."],
  ["Deadline", "Expires after 10 minutes."],
] as const;

export function ProtectionList() {
  return (
    <ul className="rounded-[20px] border border-line bg-panel px-5 py-1">
      {PROTECTIONS.map(([k, v]) => (
        <li key={k} className="flex items-start gap-4 border-b border-line py-3.5 last:border-b-0 sm:items-center">
          <ShieldCheck width={16} height={16} aria-hidden className="mt-0.5 shrink-0 text-up sm:mt-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
            <span className="shrink-0 text-sm font-semibold sm:w-[140px]">{k}</span>
            <span className="text-sm text-ink-2">{v}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}

/* ---------- Contracts ---------- */

type Status = "audited" | "unaudited" | "mock";
const STATUS_LABEL: Record<Status, string> = { audited: "Audited", unaudited: "Unaudited", mock: "Mock" };

export function ContractTable({ deployment, explorer }: { deployment: SkateDeployment | undefined; explorer: string | null }) {
  const d = deployment;
  const rows: { name: string; note: string; status: Status; addrs: [string, string][] }[] = [
    { name: "Morpho Blue", note: "v1.0.0", status: "audited", addrs: d ? [["Morpho", d.morpho], ["IRM", d.irm]] : [] },
    {
      name: "skate9 accounts",
      note: "not audited yet",
      status: "unaudited",
      addrs: d?.accounts
        ? [
            ["Factory", d.accounts.factory],
            ["Account", d.accounts.implementation],
            ...(d.vaultRouter ? [["Vault router", d.vaultRouter] as [string, string]] : []),
          ]
        : [],
    },
    {
      name: "Bundler3 + GeneralAdapter1",
      note: "older positions",
      status: "audited",
      addrs: d ? [["Bundler3", d.bundler3], ["GeneralAdapter1", d.generalAdapter1]] : [],
    },
    {
      name: "Uniswap v4 + UniversalRouter",
      note: "2.1.1",
      status: "audited",
      addrs: d ? [["PoolManager", d.uniswap.poolManager], ["UniversalRouter", d.uniswap.universalRouter]] : [],
    },
    {
      name: "Mock tokens and feeds",
      note: "testnet only",
      status: "mock",
      addrs: d ? [["USDG", d.usdg], ...sortMarkets(d.markets).map((mk): [string, string] => [mk.symbol, mk.collateral.address])] : [],
    },
  ];
  return (
    <ul className="rounded-[20px] border border-line bg-panel px-5 py-1">
      {rows.map((r) => (
        <li key={r.name} className="flex items-center gap-4 border-b border-line py-3.5 last:border-b-0">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">{r.name}</p>
            {r.addrs.length > 0 && (
              <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-3">
                {r.addrs.map(([label, addr]) =>
                  explorer ? (
                    <a
                      key={label}
                      href={`${explorer}/address/${addr}`}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="whitespace-nowrap underline decoration-line-strong underline-offset-2 transition-colors hover:text-ink hover:decoration-ink"
                    >
                      {label} <span className="num">{shortAddr(addr)}</span>
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  ) : (
                    <span key={label} className="whitespace-nowrap">
                      {label} <span className="num">{shortAddr(addr)}</span>
                    </span>
                  ),
                )}
              </p>
            )}
          </div>
          <span className="hidden shrink-0 text-[13px] text-ink-3 sm:inline">{r.note}</span>
          <span className={cn("flex shrink-0 items-center gap-1 text-xs font-semibold", r.status === "audited" ? "text-up" : "text-ink-2")}>
            {r.status === "audited" ? (
              <ShieldCheck width={14} height={14} aria-hidden />
            ) : r.status === "mock" ? (
              <FlaskConical width={14} height={14} aria-hidden />
            ) : (
              <TriangleAlert width={14} height={14} aria-hidden />
            )}
            {STATUS_LABEL[r.status]}
          </span>
        </li>
      ))}
    </ul>
  );
}

/* ---------- FAQ ---------- */

const FAQ = [
  ["Is this real money?", "No. It runs on Robinhood Chain testnet with mock tokens. Get some from the faucet."],
  ["When is a perp cheaper?", "On short holds. Opening and closing each cost a swap and skate9's fee, so for a few days a perp can come out ahead."],
  [
    "How do you estimate funding?",
    "From each venue's funding history and known events like earnings, dividends and market closures, we forecast its average over your hold. For stock holds over 90 days the range is rough. Without a fresh forecast, we use the 30-day average.",
  ],
  [
    "What happens if I'm liquidated?",
    "A liquidator repays some of your debt and takes collateral at a discount. You keep the rest. Turn on alerts to hear before it gets close.",
  ],
  [
    "Who holds my tokens?",
    "Morpho, in a position held by your skate9 account: a contract only your wallet controls. We never hold your funds, and every exit works without this app.",
  ],
  [
    "How does Earn work?",
    "It loops spUSDG, Spark's savings dollar: borrow USDG against it and deposit that into Spark's vault too, in one transaction. It goes in and out through the vault at its rate, with no pool. It beats holding while the borrow rate stays below the savings rate. The risk: a borrow rate past break-even loses money.",
  ],
  ["Why do stock prices gap?", "Stock feeds follow market hours. Over a weekend the price stands still, then can jump at the open."],
  [
    "What does skate9 charge?",
    "0.1% when you open, add to, reduce or close a position, or move one in from your wallet (0.01% on Earn). Moving from an older skate9 account, adding collateral, repaying and trims are free. You also pay the pool's swap fee and gas.",
  ],
] as const;

export function Faq() {
  return (
    <ul className="rounded-[20px] border border-line bg-panel px-5">
      {FAQ.map(([q, a]) => (
        <FaqItem key={q} q={q} a={a} />
      ))}
    </ul>
  );
}

function FaqItem({ q, a }: { q: string; a: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="border-b border-line last:border-b-0">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-4 py-4 text-left text-[15px] font-semibold"
        >
          <span className="min-w-0 flex-1">{q}</span>
          <ChevronDown
            width={16}
            height={16}
            aria-hidden
            className={cn("shrink-0 text-ink-2 transition-transform duration-200", open && "rotate-180")}
          />
        </button>
      </h3>
      <AnimatePresence initial={false}>
        {open && (
          <m.div
            id={id}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <p className="pb-4 text-sm leading-relaxed text-ink-2 text-pretty">{a}</p>
          </m.div>
        )}
      </AnimatePresence>
    </li>
  );
}
