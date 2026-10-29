import { leverageLimits, robinhoodMainnetView, toHuman, type MainnetMarketSnapshot, type MainnetVaultSnapshot, type MainnetWalletSnapshot } from "@skate/sdk";
import { Bitcoin, Eye, Unplug, Wallet } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAccount } from "wagmi";
import { cn } from "../../lib/cn";
import { referenceLeverage, snapBorrowApr, type RateInputs } from "../../lib/compare";
import { openConnect } from "../../lib/connect";
import { cleanDecimal, fmtPct, fmtPrice, fmtToken, fmtUsd, shortAddr } from "../../lib/format";
import { useFunding } from "../../lib/funding";
import { useLastSeen } from "../../lib/lastSeen";
import { useMainnet } from "../../lib/mainnet";
import { setViewNetwork } from "../../lib/network";
import { FUNDING_ASSET } from "../../lib/skate";
import { explorerAddressUrl } from "../../lib/wagmi";
import { fmtApy } from "../earn/fmt";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { PayoffChart } from "../PayoffChart";
import { StateCard, stateAction } from "../StateCard";
import { EarnLine, Hero, type HeroItem } from "../trade/Hero";
import { costCompare, fmtPct0, fmtPctTrim, useMedia } from "../trade/lib";
import { CostPerYear } from "../trade/PositionPanel";
import { MorphCard } from "../trade/TradeWidget";
import { AssetMark, buttonClass, Skeleton, Stat } from "../ui";
import { ThesisLogo } from "./ThesisLogo";

/*
 * Robinhood Chain mainnet, read only: a curation vault and its markets, on the same screens as testnet. The amount and
 * leverage can be played with; the action stays disabled because skate9 has no contracts there yet. Who runs the vault
 * comes from the chain: a curator is named only once the SDK's view lists its address (curatorName).
 */

/** skate9's fee on each trade of a long (0.1%), for the preview and the cost comparison. */
const LONG_FEE_BPS = 10;

const usd = (raw: bigint) => toHuman(raw, 6);

const panelMotion = {
  desktop: { initial: { opacity: 0, x: -36 }, animate: { opacity: 1, x: 0 }, exit: { opacity: 0, x: -36 } },
  mobile: { initial: { opacity: 0, y: -12 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: -12 } },
};
const spring = { type: "spring", stiffness: 380, damping: 38 } as const;

/** Hero on top, the widget, and the panel beside it once there's an amount: the layout of Trade and Earn. */
function Stage({ hero, widget, panel }: { hero: ReactNode; widget: ReactNode; panel: ReactNode | null }) {
  const desktop = useMedia("(min-width: 1024px)");
  const motion = desktop ? panelMotion.desktop : panelMotion.mobile;
  return (
    <div className="flex flex-col items-center gap-5 pt-1 sm:gap-6">
      {hero}
      <div className="relative flex w-full flex-col items-center gap-4 lg:flex-row lg:items-start lg:justify-center">
        <m.div layout="position" layoutDependency={!!panel} transition={spring} className="w-full max-w-[440px] lg:w-[440px] lg:shrink-0">
          <MorphCard viewKey="form">{widget}</MorphCard>
        </m.div>
        <AnimatePresence mode="popLayout">
          {panel && (
            <m.div key="panel" {...motion} transition={spring} className="w-full max-w-[440px] lg:w-[420px] lg:shrink-0">
              {panel}
            </m.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

/** The panel beside the widget, as tall as the widget on desktop. */
function Panel({ label, minHeight, children }: { label: string; minHeight: number | null; children: ReactNode }) {
  const desktop = useMedia("(min-width: 1024px)");
  return (
    <aside
      aria-label={label}
      style={desktop && minHeight ? { minHeight } : undefined}
      className="flex flex-col rounded-card border border-line bg-panel px-[22px] py-[18px] shadow-card"
    >
      {children}
    </aside>
  );
}

/** Tracks an element's height, so the panel can match the widget. */
function useHeight() {
  const ref = useRef<HTMLDivElement>(null);
  const [h, setH] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, h] as const;
}

/** The widget's padding and border around its content, so the panel's outer height matches the card's. */
const CARD_CHROME = 42;

/** "1234567.5" → "1,234,567.5", keeping whatever was typed after the point. */
const group = (s: string) => {
  const [i = "", f] = s.split(".");
  const int = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return f === undefined ? int : `${int}.${f}`;
};

/** The deposit tile in USDG, as on testnet; the balance is the wallet's mainnet USDG. */
function DepositInput({ value, onChange, balance }: { value: string; onChange: (v: string) => void; balance: bigint | undefined }) {
  const display = group(value);
  const size = display.length > 13 ? "text-[22px]" : display.length > 9 ? "text-[28px]" : "text-[36px]";
  return (
    <div className="rounded-tile bg-raised p-4 transition-shadow focus-within:ring-1 focus-within:ring-line-strong">
      <span className="text-sm font-medium text-ink-2">Deposit</span>
      <div className="mt-1 flex items-center justify-between gap-3">
        <input
          aria-label="Amount of USDG"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          placeholder="0"
          value={display}
          onChange={(e) => {
            const raw = e.target.value;
            const v = cleanDecimal(raw);
            if (v === "" && raw.trim() !== "") return;
            if ((v.split(".")[1]?.length ?? 0) > 6) return;
            onChange(v);
          }}
          className={cn("num h-[47px] w-full min-w-0 flex-1 bg-transparent font-semibold tracking-[-1px] text-ink outline-none placeholder:text-ink-3", size)}
        />
        <span className="flex h-10 shrink-0 items-center gap-2 rounded-full bg-chip py-1.5 pr-3.5 pl-1.5">
          <AssetMark symbol="USDG" size={28} />
          <span className="text-base font-semibold">USDG</span>
        </span>
      </div>
      <div className="mt-1 flex min-h-5 items-center justify-between gap-3 text-[13px] font-medium">
        <span className="num truncate text-ink-2">{fmtUsd(Number(value) || 0, { cents: true })}</span>
        {balance !== undefined && (
          <span className="flex shrink-0 items-center gap-1.5 text-ink-2">
            <Wallet width={14} height={14} aria-hidden className="text-ink-3" />
            <span className="sr-only">Balance</span>
            <span className="num">{fmtToken(balance, 6, 2)}</span>
            <button
              type="button"
              aria-label="Use full balance of USDG"
              disabled={balance === 0n}
              onClick={() => onChange(fmtToken(balance, 6, 6).replace(/,/g, ""))}
              className="rounded-md bg-chip px-[7px] py-0.5 text-xs font-semibold text-ink transition-colors hover:bg-chip-hover disabled:text-ink-3"
            >
              Max
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

/** The disabled action and the way back to testnet. */
function ViewOnly() {
  return (
    <div className="flex flex-col items-center gap-2.5 pt-2">
      <button type="button" disabled className={buttonClass("primary", "lg", "w-full")}>
        View only on mainnet
      </button>
      <p className="text-center text-[13px] font-medium text-ink-3">
        skate9 isn't live on mainnet yet.{" "}
        <button type="button" onClick={() => setViewNetwork("testnet")} className="font-semibold text-ink-2 hover:text-ink">
          Try it on testnet
        </button>
      </p>
    </div>
  );
}

function Row({ k, children, sub }: { k: ReactNode; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
      <dt className="shrink-0 font-medium text-ink-2">{k}</dt>
      <dd className="flex min-w-0 items-center gap-1.5">
        <span className="num truncate font-semibold">{children}</span>
        {sub && <span className="num shrink-0 font-medium text-ink-3">{sub}</span>}
      </dd>
    </div>
  );
}

function Summary({ children }: { children: ReactNode }) {
  return <dl className="flex flex-col gap-3 rounded-tile border border-line px-4 py-3.5">{children}</dl>;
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

/** Skeletons while mainnet loads; `hero` (the last headline seen) takes the place of the top two. */
function Loading({ hero }: { hero?: ReactNode }) {
  return (
    <div aria-busy className="flex flex-col items-center gap-5 pt-1 sm:gap-6">
      {hero ?? (
        <>
          <Skeleton className="h-6 w-72" />
          <Skeleton className="h-[72px] w-full max-w-[560px]" />
        </>
      )}
      <Skeleton className="h-[420px] w-full max-w-[440px] rounded-card" />
    </div>
  );
}

function useOverview() {
  const { address } = useAccount();
  return useMainnet(address);
}

/* ---------- Trade ---------- */

/** Where the last mainnet headline is kept, for the next load's first paint. */
const HERO_KEY = `hero:${robinhoodMainnetView.chainId}`;
const NO_ITEMS: HeroItem[] = [];

/** Trade on mainnet: the Thesis NVDA market, previewed like a testnet long. */
export function MainnetTrade() {
  const q = useOverview();
  // Started here, not in TradeView, so funding loads alongside the overview instead of after it.
  useFunding();
  const seen = useLastSeen<HeroItem[]>(HERO_KEY, undefined);
  if (q.isError && !q.data) return <Failed retry={() => void q.refetch()} />;
  const snap = q.data?.markets.find((x) => x.market.leverageable);
  if (!q.data || !snap) {
    const first = seen?.[0];
    const hero = seen && first ? <Hero items={seen} locked={undefined} symbol={first.symbol} reserve={false} earn={null} /> : undefined;
    return <Loading hero={hero} />;
  }
  return <TradeView snap={snap} wallet={q.data.wallet} />;
}

function TradeView({ snap, wallet }: { snap: MainnetMarketSnapshot; wallet: MainnetWalletSnapshot | null }) {
  const sym = snap.market.symbol;
  const funding = useFunding();
  const rows = funding.data?.assets[FUNDING_ASSET[sym] ?? ""];
  const limits = leverageLimits(snap.market.params.lltv);
  const refLev = referenceLeverage(limits.recommendedMax);
  const [amount, setAmount] = useState("");
  const [lev, setLev] = useState(refLev);
  const [costOpen, setCostOpen] = useState(false);
  const [card, cardH] = useHeight();

  const rates: RateInputs = useMemo(
    () => ({ borrowRatePerSecond: snap.borrowRatePerSecond, borrowApy: snap.borrowApy, swapFeeBps: 0, tradeFeeBps: LONG_FEE_BPS }),
    [snap.borrowRatePerSecond, snap.borrowApy],
  );
  const refCmp = useMemo(() => costCompare(rates, rows, refLev), [rates, rows, refLev]);
  const cmp = useMemo(() => costCompare(rates, rows, lev), [rates, rows, lev]);
  const compareFor = useCallback((days: number) => costCompare(rates, rows, lev, days), [rates, rows, lev]);
  const liveItems: HeroItem[] = useMemo(() => (refCmp && refCmp.save > 0 ? [{ symbol: sym, lev: refLev, save: refCmp.save }] : []), [refCmp, sym, refLev]);
  // As on testnet: the headline renders from the last values seen, then rolls to live ones once funding lands.
  const items = useLastSeen(HERO_KEY, funding.data || funding.isError ? liveItems : undefined, !!funding.data) ?? NO_ITEMS;

  const equity = Number(amount) || 0;
  const has = equity > 0;
  const save = cmp?.save;
  const locked = useMemo(() => (!has ? undefined : save !== undefined && save > 0 ? { symbol: sym, lev, save } : null), [has, save, sym, lev]);

  // A plain preview at the oracle price: no pool quote on mainnet, so no swap cost.
  const debt = equity * (lev - 1);
  const ltv = (lev - 1) / lev;
  const liqPrice = ltv > 0 ? (snap.price * ltv) / snap.lltv : null;
  const drop = liqPrice !== null ? 1 - liqPrice / snap.price : null;
  const health = ltv > 0 ? snap.lltv / ltv : Infinity;
  const yearly = debt * snapBorrowApr(rates);
  // skate9's fee on opening: the deposit and the borrow both go into the buy.
  const skateFee = (equity * lev * LONG_FEE_BPS) / 10_000;

  const widget = (
    <div ref={card} className="flex flex-col gap-2">
      <h2 className="sr-only">Preview a leveraged long</h2>
      <div className="flex items-center pb-2">
        <span className="flex h-10 min-w-0 items-center gap-2.5 rounded-full border border-line bg-raised py-[5px] pr-3.5 pl-[5px]">
          <AssetMark symbol={sym} size={30} />
          <span className="text-base font-semibold">{sym}</span>
          <span className="num text-sm font-medium text-ink-2">{fmtPrice(snap.price)}</span>
        </span>
      </div>
      <DepositInput value={amount} onChange={setAmount} balance={wallet?.usdgBalance} />
      <div className="flex flex-col items-center gap-5 px-2 pt-[22px] pb-3.5">
        <LeverageReadout value={lev} />
        <LeverageRuler
          className="w-full"
          value={lev}
          onChange={setLev}
          min={1.1}
          max={limits.recommendedMax}
          valueText={`${lev.toFixed(2)} times${drop !== null ? `. Liquidates after a ${fmtPct(drop, 1)} drop` : ""}`}
        />
      </div>
      {has && (
        <Summary>
          <Row k="Long" sub={fmtUsd(equity * lev, { cents: false })}>
            {((equity * lev) / snap.price).toLocaleString("en-US", { maximumFractionDigits: 2 })} {sym}
          </Row>
          <Row k="Liquidation" sub={drop !== null ? `−${Math.round(drop * 100)}%` : undefined}>
            {liqPrice !== null ? fmtPrice(liqPrice) : "None"}
          </Row>
          <Row k="skate9 fee">{fmtUsd(skateFee, { cents: true })}</Row>
          <Row k="Available to borrow">{fmtUsd(usd(snap.liquidity), { compact: true })}</Row>
        </Summary>
      )}
      <ViewOnly />
    </div>
  );

  const panel = has ? (
    <Panel label="Position preview" minHeight={cardH && cardH + CARD_CHROME}>
      <h2 className="text-[15px] font-semibold">Payoff</h2>
      <PayoffChart className="mt-3" symbol={sym} price={snap.price} equityUsd={equity} leverage={lev} liqPrice={liqPrice} defaultMove={0.2} />
      <div className="my-3 h-px bg-line" />
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Stat label="LTV" value={fmtPctTrim(ltv)} sub={`of ${fmtPctTrim(snap.lltv)}`}>
          <span aria-hidden className="relative mt-1 block h-1 rounded-full bg-chip">
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink transition-[width] duration-300" style={{ width: `${Math.min(ltv, 1) * 100}%` }} />
            <span className="absolute -top-[3px] h-2.5 w-0.5 -translate-x-1/2 rounded-full bg-down" style={{ left: `${snap.lltv * 100}%` }} />
          </span>
        </Stat>
        <Stat label="Health" value={Number.isFinite(health) ? health.toFixed(2) : "—"} />
        <Stat label="Debt" value={`${debt.toLocaleString("en-US", { maximumFractionDigits: debt < 10 ? 2 : 0 })} USDG`} />
        <Stat label="Borrow APY" value={fmtPct(rates.borrowApy)} />
        <Stat label="Utilization" value={fmtPct(snap.utilization, 1)} />
        <Stat label="Net cost" value={`${fmtUsd(yearly, { cents: yearly < 10 })}/yr`} sub={fmtPctTrim(yearly / equity)} />
      </dl>
      {cmp && (
        <>
          <div className="my-3 h-px bg-line" />
          <CostPerYear cmp={cmp} compareFor={compareFor} equityUsd={equity} open={costOpen} onOpen={setCostOpen} />
        </>
      )}
    </Panel>
  ) : null;

  return (
    <Stage hero={<Hero items={items} locked={locked} symbol={sym} reserve={items.length === 0 && funding.isPending} earn={null} />} widget={widget} panel={panel} />
  );
}

/* ---------- Earn ---------- */

/** Earn on mainnet: deposit USDG into the curation vault. */
export function MainnetEarn() {
  const q = useOverview();
  if (q.isError && !q.data) return <Failed retry={() => void q.refetch()} />;
  if (!q.data) return <Loading />;
  return <EarnView vault={q.data.vault} wallet={q.data.wallet} />;
}

/** "Oct 30" from "2026-10-30". */
const fmtMaturity = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export function EarnView({ vault, wallet }: { vault: MainnetVaultSnapshot; wallet: MainnetWalletSnapshot | null }) {
  const [amount, setAmount] = useState("");
  const [card, cardH] = useHeight();
  const deposit = Number(amount) || 0;
  const has = deposit > 0;
  const yearly = deposit * vault.apy;

  const hero = (
    <section aria-labelledby="earn-h" className="flex w-full flex-col items-center gap-2.5 text-center sm:gap-4">
      <h1 id="earn-h" className="text-[13px] font-medium text-ink-2 sm:text-lg">
        {vault.curatorName === "Thesis" ? (
          <>
            Lend dollars through a vault from <ThesisLogo height="0.84em" className="text-ink" />
          </>
        ) : vault.curatorName ? (
          `Lend dollars through a vault from ${vault.curatorName}`
        ) : (
          "Lend dollars through a Morpho vault"
        )}
      </h1>
      {/* As on testnet, the line hides while the vault earns nothing. */}
      {vault.apy > 0 && (
        <>
          <p className="sr-only">Earn {fmtApy(vault.apy)} on USDG</p>
          <AnimatePresence initial={false}>
            <EarnLine apy={vault.apy} />
          </AnimatePresence>
        </>
      )}
    </section>
  );

  const widget = (
    <div ref={card} className="flex flex-col gap-2">
      <h2 className="sr-only">Preview a vault deposit</h2>
      <div className="flex items-center pb-2">
        <span className="flex h-10 min-w-0 items-center gap-2.5 rounded-full border border-line bg-raised py-[5px] pr-4 pl-[5px]">
          <AssetMark symbol="USDG" size={30} />
          <span className="truncate text-base font-semibold">{vault.name}</span>
          {vault.curatorName === "Thesis" && <ThesisLogo height={11} className="shrink-0 text-ink-2" />}
        </span>
      </div>
      <DepositInput value={amount} onChange={setAmount} balance={wallet?.usdgBalance} />
      <div className="flex flex-col items-center gap-2.5 px-2 pt-[26px] pb-[22px]">
        <p className="flex items-end gap-2.5">
          <span className="display glow num text-[44px]">{fmtApy(vault.apy)}</span>
          <span className="pb-2 text-[15px] font-semibold text-ink-3">APY</span>
        </p>
        <p className="text-[13px] font-medium text-ink-3">Variable rate, no lockup.</p>
      </div>
      {has && (
        <Summary>
          <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
            <dt className="font-medium text-ink-2">Earn</dt>
            <dd className="flex items-center gap-1.5">
              <span className="display num text-xl text-up">+{fmtUsd(yearly, { cents: yearly < 10 })}</span>
              <span className="font-medium text-ink-3">a year</span>
            </dd>
          </div>
          <Row k="Curator fee" sub="of interest">
            {fmtPct0(vault.performanceFee)}
          </Row>
        </Summary>
      )}
      <ViewOnly />
    </div>
  );

  return <Stage hero={hero} widget={widget} panel={has ? <VaultPanel vault={vault} minHeight={cardH && cardH + CARD_CHROME} /> : null} />;
}

/** Where the vault lends, and how much of it can be withdrawn now. */
export function VaultPanel({ vault, minHeight }: { vault: MainnetVaultSnapshot; minHeight: number | null }) {
  const total = usd(vault.totalAssets);
  const idleWeight = total > 0 ? usd(vault.idle) / total : 0;
  const lent = vault.allocations.reduce((s, a) => s + usd(a.supplied), 0);
  const utilization = lent > 0 ? vault.allocations.reduce((s, a) => s + usd(a.supplied) * a.market.utilization, 0) / lent : null;
  const ready = usd(vault.idle) + vault.allocations.reduce((s, a) => s + Math.min(usd(a.supplied), usd(a.market.liquidity)), 0);
  const shades = ["bg-ink", "bg-ink/35", "bg-ink/20"];
  const rows = [
    ...vault.allocations.map((a, i) => ({
      key: a.market.market.id,
      icon: a.market.market.collateral.symbol === "NVDA" ? <AssetMark symbol="NVDA" size={28} /> : <BtcMark />,
      name: a.market.market.symbol.replace(/ \(.*\)$/, ""),
      sub: a.market.market.matures ? `Fixed-term loans, end ${fmtMaturity(a.market.market.matures)}` : "Longs borrow here",
      weight: a.weight,
      apy: a.market.supplyApy,
      shade: shades[i] ?? "bg-ink/20",
    })),
    { key: "idle", icon: <AssetMark symbol="USDG" size={28} />, name: "Idle", sub: "Ready for withdrawals", weight: idleWeight, apy: 0, shade: "bg-ink/10" },
  ];
  return (
    <Panel label="Where the vault lends" minHeight={minHeight}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold">Where it lends</h2>
        <span className="text-xs font-medium text-ink-3">picked by {vault.curatorName ?? "its curator"}</span>
      </div>
      <div aria-hidden className="mt-3.5 flex h-2 gap-[3px]">
        {rows
          .filter((r) => r.weight > 0)
          .map((r) => (
            <span key={r.key} className={cn("h-full rounded-full transition-[flex-grow] duration-300", r.shade)} style={{ flexGrow: r.weight }} />
          ))}
      </div>
      <ul className="mt-2">
        {rows.map((r) => (
          <li key={r.key} className="flex items-center gap-3 py-2.5">
            <span aria-hidden className={cn("h-[30px] w-[3px] shrink-0 rounded-full", r.shade)} />
            {r.icon}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold">{r.name}</span>
              <span className="block truncate text-xs font-medium text-ink-3">{r.sub}</span>
            </span>
            <span className="text-right">
              <span className="num block text-sm font-semibold">{fmtPct0(r.weight)}</span>
              <span className="num block text-xs font-medium text-ink-3">{fmtApy(r.apy)} APY</span>
            </span>
          </li>
        ))}
      </ul>
      <div className="my-3 h-px bg-line" />
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Stat label="Utilization" value={utilization === null ? "—" : fmtPct0(utilization)} />
        <Stat label="Deposits" value={fmtUsd(total, { compact: true })} />
        <Stat label="Ready to withdraw" value={fmtUsd(ready, { compact: true })} />
        <Stat label="Curator" value={vault.curatorName ?? <Curator address={vault.curator} />} />
      </dl>
    </Panel>
  );
}

/** An unnamed curator: its address, short, linked to mainnet's explorer. */
function Curator({ address }: { address: string }) {
  const href = explorerAddressUrl(robinhoodMainnetView.chainId, address);
  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener" className="hover:underline">
      {shortAddr(address)}
    </a>
  ) : (
    shortAddr(address)
  );
}

function BtcMark() {
  return (
    <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-chip text-ink">
      <Bitcoin width={16} height={16} />
    </span>
  );
}

/* ---------- Portfolio ---------- */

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
  const held = w?.positions.filter((p) => p.supplied > 0n || p.collateral > 0n || p.debt > 0n) ?? [];
  return (
    <div className="flex flex-col items-center gap-5 pt-1 sm:gap-6">
      <h1 className="text-center text-[13px] font-medium text-ink-2 sm:text-lg">Your mainnet holdings</h1>
      <section className="w-full max-w-[440px] rounded-[26px] border border-line bg-panel p-5 shadow-card sm:rounded-card sm:p-6">
        {!w ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-5">
              <Stat label={q.data?.vault.curatorName ? `${q.data.vault.curatorName} vault` : "Vault"} value={fmtUsd(usd(w.vaultAssets))} />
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
          </>
        )}
        <ViewOnly />
      </section>
    </div>
  );
}

/** Pages with nothing to show on mainnet (Activity, Faucet). */
export function MainnetOnlyTestnet() {
  return (
    <StateCard
      icon={Eye}
      title="Mainnet is view only"
      body="Trade, Earn and Portfolio show the mainnet vault and markets."
      action={
        <button type="button" onClick={() => setViewNetwork("testnet")} className={stateAction("secondary")}>
          Switch to testnet
        </button>
      }
      className="mt-8 sm:mt-14"
    />
  );
}
