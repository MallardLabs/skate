import { Link } from "@tanstack/react-router";
import { ArrowRight, Bell, Clock3, Gauge, Landmark, Percent, Repeat, Wallet, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { AssetMark, Segmented } from "../ui";
import { useSimMarkets } from "./simData";
import { lev, levForDrop, liquidationIncentive, money, pctTrim, PERP_MM, perpLiqDrop, skateLiqDrop, type SimMarket } from "./simMath";

const drop = (x: number) => `${Number((Math.max(x, 0) * 100).toFixed(1))}%`;

/** Perp vs skate9 liquidation: the two formulas, a live comparator, why they differ, and what liquidation does. */
export function LiquidationExplained() {
  const markets = useSimMarkets();
  const [symbol, setSymbol] = useState(markets[0]?.symbol ?? "NVDA");
  const market = markets.find((mk) => mk.symbol === symbol) ?? markets[0];
  if (!market) return null;
  return (
    <div className="flex flex-col gap-3">
      <Formulas market={market} />
      <Comparator markets={markets} market={market} onMarket={setSymbol} />

      <h3 className="mt-7 text-[15px] font-semibold">Why the gap</h3>
      <IconList
        items={[
          [Repeat, "The liquidator has to sell your collateral on-chain, so lenders keep a buffer."],
          [Clock3, "Tokenized stocks can gap at the open."],
          [Percent, "In return you pay interest only on what you borrow, not funding on the whole position."],
        ]}
      />

      <h3 className="mt-7 text-[15px] font-semibold">At liquidation</h3>
      <AtLiquidation market={market} />

      <h3 className="mt-7 text-[15px] font-semibold">Tips</h3>
      <IconList
        items={[
          [Gauge, "Want a perp-like cushion? Use less leverage."],
          [
            Wallet,
            <>
              Add collateral or cut leverage from{" "}
              <Link to="/portfolio" className="font-semibold text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                Portfolio
              </Link>
              .
            </>,
          ],
          [Bell, "Turn on alerts from the bell in the header."],
        ]}
      />
    </div>
  );
}

function Formulas({ market }: { market: SimMarket }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="flex flex-col gap-2.5 rounded-[20px] border border-line bg-panel p-5">
        <span className="text-[13px] font-semibold text-ink-2">Perps</span>
        <span className="display text-lg tracking-[-0.025em] sm:text-xl">1/L − margin</span>
        <span className="num text-[13px] font-medium text-ink-3">
          2× with a {pctTrim(PERP_MM)} maintenance margin: {drop(perpLiqDrop(2))}
        </span>
      </div>
      <div className="flex flex-col gap-2.5 rounded-[20px] border border-line-strong bg-raised p-5">
        <span className="text-[13px] font-semibold">skate9</span>
        <span className="display text-lg tracking-[-0.025em] sm:text-xl">1 − (L − 1) / (L × LLTV)</span>
        <span className="num text-[13px] font-medium text-ink-2">
          {market.symbol} at 2×, LLTV {pctTrim(market.lltv)}: {drop(skateLiqDrop(2, market.lltv))}
        </span>
      </div>
    </div>
  );
}

/** Drag the leverage; see the price drop each one survives, and the skate9 leverage that matches a perp's cushion. */
function Comparator({ markets, market, onMarket }: { markets: SimMarket[]; market: SimMarket; onMarket: (s: string) => void }) {
  const [L, setL] = useState(2);
  const perp = perpLiqDrop(L);
  const skate = skateLiqDrop(L, market.lltv);
  const over = L > market.maxLev + 1e-9;
  const match = Math.floor(levForDrop(perp, market.lltv) * 20) / 20;
  return (
    <div className="rounded-[24px] border border-line bg-panel p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="-m-1 max-w-full overflow-x-auto p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <Segmented
            label="Market"
            tone="soft"
            size="sm"
            value={market.symbol}
            onChange={onMarket}
            options={markets.map((mk) => ({
              value: mk.symbol,
              label: (
                <span className="flex items-center gap-1.5">
                  <AssetMark symbol={mk.symbol} size={16} />
                  {mk.symbol}
                </span>
              ),
            }))}
          />
        </div>
        <LeverageReadout value={L} className="text-[32px]" />
      </div>
      <div className="-mx-3 mt-4 rounded-[12px] px-3 py-1 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ink">
        <LeverageRuler
          value={L}
          onChange={setL}
          min={1.1}
          max={3.5}
          label="Leverage to compare"
          valueText={`${L.toFixed(2)} times. Perp liquidated after a ${drop(perp)} drop, skate9 after ${drop(skate)}.`}
        />
      </div>

      <dl className="mt-5 flex flex-col gap-4">
        <Bar label="Perp" note={`${pctTrim(PERP_MM)} margin`} text={`Liquidated after a ${drop(perp)} drop`} value={perp} tone="perp" />
        <Bar
          label="skate9"
          note={`${market.symbol}, LLTV ${pctTrim(market.lltv)}`}
          text={over ? `Not offered above ${lev(market.maxLev)}` : `After a ${drop(skate)} drop`}
          value={skate}
          tone={over ? "muted" : "skate"}
        />
      </dl>
      <p className="mt-5 text-[15px] font-semibold text-pretty">
        For the same cushion as a {lev(L)} perp, use about {lev(match)} on skate9.
      </p>
    </div>
  );
}

function Bar({ label, note, text, value, tone }: { label: string; note: string; text: string; value: number; tone: "perp" | "skate" | "muted" }) {
  const pct = `${Math.min(Math.max(value, 0), 1) * 100}%`;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <dt className="min-w-0 truncate">
          <span className={cn("font-semibold", tone === "perp" && "text-ink-2")}>{label}</span>
          <span className="ml-2 font-medium text-ink-3">{note}</span>
        </dt>
        <dd className={cn("num shrink-0 font-semibold", tone === "skate" ? "text-ink" : "text-ink-2")}>{text}</dd>
      </div>
      <div aria-hidden className="relative mt-2 h-2.5 rounded-full bg-chip">
        <span
          className={cn(
            "absolute inset-y-0 left-0 rounded-full transition-[width] duration-300",
            tone === "skate" ? "bg-ink" : tone === "perp" ? "bg-ink/35" : "bg-ink/10",
          )}
          style={{ width: pct }}
        />
        <span
          className={cn("absolute -top-[3px] h-4 w-0.5 -translate-x-1/2 rounded-full transition-[left] duration-300", tone === "muted" ? "hidden" : "bg-down")}
          style={{ left: pct }}
        />
      </div>
    </div>
  );
}

/** A worked example with the market's real incentive: $1,000 of debt repaid. */
function AtLiquidation({ market }: { market: SimMarket }) {
  const lif = liquidationIncentive(market.lltv);
  const repaid = 1000;
  const steps: { icon: LucideIcon; title: string; value: string }[] = [
    { icon: Landmark, title: "Liquidator repays", value: `${repaid.toLocaleString("en-US")} USDG of debt` },
    { icon: Repeat, title: "Takes", value: `${money(repaid * lif, true)} of ${market.symbol}` },
    { icon: Wallet, title: "You keep", value: "the rest" },
  ];
  return (
    <>
      <p className="text-[15px] leading-relaxed text-ink-2 text-pretty">
        A liquidator repays part of your debt and takes collateral worth that much plus an incentive, {pctTrim(lif - 1)} on{" "}
        {market.symbol}. You keep the rest.
      </p>
      <ol className="mt-1 grid gap-2 rounded-[20px] border border-line bg-panel p-3 sm:flex sm:items-center sm:gap-2.5 sm:p-4">
        {steps.map((s, i) => (
          <li key={s.title} className="flex min-w-0 items-center gap-2.5 sm:flex-1">
            <div className="flex min-w-0 flex-1 items-center gap-3 rounded-tile bg-raised px-3.5 py-3">
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-chip">
                <s.icon width={15} height={15} />
              </span>
              <span className="min-w-0">
                <span className="block text-xs font-medium text-ink-3">{s.title}</span>
                <span className="num block truncate text-sm font-semibold">{s.value}</span>
              </span>
            </div>
            {i < steps.length - 1 && <ArrowRight width={15} height={15} aria-hidden className="hidden shrink-0 text-ink-3 sm:block" />}
          </li>
        ))}
      </ol>
      <p className="text-[13px] text-ink-3">
        Morpho's incentive: min(1.15, 1 / (0.3 × LLTV + 0.7)). Lower LLTV, bigger incentive.
      </p>
    </>
  );
}

function IconList({ items }: { items: [LucideIcon, ReactNode][] }) {
  return (
    <ul className="rounded-[20px] border border-line bg-panel px-5 py-1">
      {items.map(([Icon, text], i) => (
        <li key={i} className="flex items-start gap-3.5 border-b border-line py-3.5 last:border-b-0">
          <Icon width={16} height={16} aria-hidden className="mt-0.5 shrink-0 text-ink-2" />
          <span className="text-sm leading-normal text-ink-2 text-pretty">{text}</span>
        </li>
      ))}
    </ul>
  );
}
