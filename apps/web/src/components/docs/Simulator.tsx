import { Landmark, Layers, Repeat, TriangleAlert, Wallet, type LucideIcon } from "lucide-react";
import { m, useInView, useReducedMotion } from "motion/react";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { cleanDecimal } from "../../lib/format";
import { isFixture } from "../../lib/funding";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { PayoffChart } from "../PayoffChart";
import { AnimatedNumber, AssetMark, Segmented, Stat } from "../ui";
import { useMarketRates, useSimMarkets } from "./simData";
import {
  HOLDS,
  holdingCosts,
  lev,
  money,
  pctTrim,
  perpLiqDrop,
  signedMoney,
  signedPct,
  simulate,
  units,
  type HoldDays,
  type SimCosts,
  type SimResult,
} from "./simMath";

/** The chart only redraws when the position changes, not while the price-move slider drags. */
const Chart = memo(PayoffChart);

const MINUS = "−";
/** 0.134 → "13.4%", 0.096 → "9.6%", 0.2251 → "22.5%". */
const dropPct = (x: number) => `${Number((x * 100).toFixed(1))}%`;
/** Takeaway rounding: whole percent from 10% up. */
const dropShort = (x: number) => `${Number((x * 100).toFixed(x < 0.1 ? 1 : 0))}%`;

/**
 * Docs simulator: pick a market, a deposit and leverage, then move the price. Shows the one-transaction bundle, the
 * payoff, liquidation, and what holding costs against perp funding. All state lives here so dragging a slider never
 * re-renders the rest of the Docs page.
 */
export function Simulator() {
  const markets = useSimMarkets();
  const [symbol, setSymbol] = useState(markets[0]?.symbol ?? "NVDA");
  const [amount, setAmount] = useState("1000");
  const [levPick, setLevPick] = useState<number | null>(null);
  const [movePct, setMovePct] = useState(10);
  const [hold, setHold] = useState<HoldDays>(30);

  const market = markets.find((mk) => mk.symbol === symbol) ?? markets[0];
  const rates = useMarketRates(market?.symbol ?? symbol);
  const lltv = market?.lltv ?? 0.77;
  const maxLev = market?.maxLev ?? 3;
  // A pick from a roomier market is kept, and clamped here, so switching back restores it.
  const L = Math.min(Math.max(levPick ?? market?.refLev ?? 2, 1.1), maxLev);
  const equity = Math.min(Number(amount) || 0, 1e9);
  const move = movePct / 100;

  const r = useMemo(
    () => simulate({ equity, leverage: L, move, holdDays: hold, lltv, price: rates.price, borrowApr: rates.borrowApr }),
    [equity, L, move, hold, lltv, rates.price, rates.borrowApr],
  );
  const costs = useMemo(
    () =>
      holdingCosts(rates.rows, { equity, leverage: L, holdDays: hold, borrowApr: rates.borrowApr, swapBps: rates.swapBps, tradeFeeBps: rates.tradeFeeBps }),
    [rates.rows, equity, L, hold, rates.borrowApr, rates.swapBps, rates.tradeFeeBps],
  );
  const perpDrop = perpLiqDrop(L);

  if (!market) return null;
  const sym = market.symbol;
  const holdLabel = HOLDS.find((h) => h.days === hold)!.label;
  const fundingLive = costs.live && !isFixture;
  const note =
    rates.live && fundingLive
      ? costs.forecast
        ? `Live ${sym} price and borrow rate. Expected funding.`
        : `Live ${sym} price, borrow rate and funding.`
      : rates.live
        ? `Live ${sym} price and borrow rate. ${costs.live ? "Sample" : "Example"} funding.`
        : fundingLive
          ? `Example price and borrow rate. ${costs.forecast ? "Expected" : "Live"} funding.`
          : "Example price and rates.";

  return (
    <div className="flex flex-col gap-5 rounded-card border border-line bg-panel p-4 shadow-card sm:gap-6 sm:p-6">
      {/* Inputs */}
      <div className="grid gap-3 md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-3">
          <div className="-m-1 overflow-x-auto p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <Segmented
              label="Market"
              tone="soft"
              value={sym}
              onChange={setSymbol}
              options={markets.map((mk) => ({
                value: mk.symbol,
                label: (
                  <span className="flex items-center gap-1.5">
                    <AssetMark symbol={mk.symbol} size={18} />
                    {mk.symbol}
                  </span>
                ),
              }))}
            />
          </div>
          <DepositField value={amount} onChange={setAmount} symbol={sym} />
        </div>
        <div className="flex min-w-0 flex-col rounded-tile bg-raised px-4 pt-4 pb-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium text-ink-2">Leverage</span>
            <span className="num text-[13px] font-medium text-ink-3">LLTV {pctTrim(lltv)}</span>
          </div>
          <LeverageReadout value={L} className="mt-2 self-center text-[40px]" />
          <div className="-mx-3 mt-3 rounded-[12px] px-3 py-1 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ink">
            <LeverageRuler
              value={L}
              onChange={setLevPick}
              min={1.1}
              max={maxLev}
              label={`Leverage on ${sym}`}
              valueText={`${L.toFixed(2)} times. A ${dropPct(r.liqDrop)} drop liquidates.`}
            />
          </div>
        </div>
      </div>

      <Bundle equity={equity} debt={r.debt} units={r.units} symbol={sym} price={rates.price} leverage={L} />

      <div className="h-px bg-line" />

      {/* Outcome */}
      <div className="grid gap-6 md:grid-cols-2 md:gap-8">
        <div className="flex min-w-0 flex-col gap-5">
          <Chart symbol={sym} price={rates.price} equityUsd={equity} leverage={L} liqPrice={r.liqPrice} defaultMove={move} />
          <MoveSlider
            value={movePct}
            onChange={setMovePct}
            r={r}
            perpDrop={perpDrop}
            price={rates.price}
            symbol={sym}
          />
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <span aria-hidden className="text-sm font-medium text-ink-2">
              Hold for
            </span>
            <Segmented
              label="Hold for"
              tone="soft"
              size="sm"
              value={hold}
              onChange={setHold}
              options={HOLDS.map((h) => ({ value: h.days, label: h.label }))}
            />
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <PnlTile r={r} move={move} holdLabel={holdLabel} equity={equity} />
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3.5">
            <Stat
              label="Exposure"
              value={<AnimatedNumber value={r.exposure} format={(v) => money(v, false)} />}
              sub={`${units(r.units)} ${sym}`}
            />
            <Stat label="Debt" value={<AnimatedNumber value={r.debt} format={(v) => money(v, false)} />} sub="USDG" />
            <Stat
              label="Liquidation"
              value={<AnimatedNumber value={r.liqPrice} format={(v) => money(v)} />}
              sub={`${MINUS}${dropPct(r.liqDrop)}`}
              tone={r.liquidated ? "down" : undefined}
            >
              {r.liqDrop - r.liqDropEnd >= 0.01 && (
                <p className="mt-0.5 truncate text-[11px] font-medium text-ink-3">
                  {MINUS}
                  {dropPct(r.liqDropEnd)} after {holdLabel} of interest
                </p>
              )}
            </Stat>
            <Stat
              label="Health"
              from={r.healthAt.toFixed(2) !== r.health.toFixed(2) ? r.health.toFixed(2) : undefined}
              value={r.healthAt.toFixed(2)}
              tone={r.liquidated ? "down" : undefined}
            />
          </dl>
          <div className="h-px bg-line" />
          <HoldingCost c={costs} holdLabel={holdLabel} debt={r.debt} exposure={r.exposure} />
        </div>
      </div>

      <div className="h-px bg-line" />

      <div>
        <p className="text-[15px] leading-snug font-semibold text-pretty sm:text-base">
          <Takeaway r={r} leverage={L} movePct={movePct} holdLabel={holdLabel} />
        </p>
        <p className="mt-1.5 text-[13px] text-ink-3">{note}</p>
      </div>
    </div>
  );
}

/* ---------- Inputs ---------- */

/** "1234567.5" → "1,234,567.5", keeping whatever was typed after the point. */
const group = (s: string) => {
  const [i = "", f] = s.split(".");
  const int = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return f === undefined ? int : `${int}.${f}`;
};

function DepositField({ value, onChange, symbol }: { value: string; onChange: (v: string) => void; symbol: string }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  const display = group(value);

  // Keep the caret on the same digit when grouping commas come and go.
  useLayoutEffect(() => {
    const el = input.current;
    const want = caret.current;
    if (!el || want === null || document.activeElement !== el) return;
    caret.current = null;
    let pos = 0;
    for (let seen = 0; pos < display.length && seen < want; pos++) if (display[pos] !== ",") seen++;
    el.setSelectionRange(pos, pos);
  }, [display]);

  return (
    <div className="rounded-tile bg-raised p-4 has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ink/40">
      <label htmlFor={id} className="text-sm font-medium text-ink-2">
        Deposit
      </label>
      <div className="mt-1 flex items-center gap-0.5">
        <span aria-hidden className="num text-[32px] font-semibold tracking-[-1px] text-ink-3">
          $
        </span>
        <input
          ref={input}
          id={id}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          placeholder="0"
          value={display}
          onChange={(e) => {
            const raw = e.target.value;
            const v = cleanDecimal(raw);
            if (v === "" && raw.trim() !== "") return;
            const [int = "", frac] = v.split(".");
            if (int.length > 9 || (frac?.length ?? 0) > 2) return;
            caret.current = raw.slice(0, e.target.selectionStart ?? raw.length).replace(/,/g, "").length;
            onChange(v);
          }}
          className="num h-11 w-full min-w-0 flex-1 bg-transparent text-[32px] font-semibold tracking-[-1px] text-ink outline-none placeholder:text-ink-3"
        />
      </div>
      <p className="mt-1 text-[13px] font-medium text-ink-3">In USDG or {symbol}, same position</p>
    </div>
  );
}

/** Price move from −50% to +50%. A native range sits over the drawn track, so drag, click and arrow keys all work. */
function MoveSlider({
  value,
  onChange,
  r,
  perpDrop,
  price,
  symbol,
}: {
  value: number;
  onChange: (v: number) => void;
  r: SimResult;
  perpDrop: number;
  price: number;
  symbol: string;
}) {
  const id = useId();
  const at = (pct: number) => `${(Math.min(Math.max(pct, -50), 50) + 50)}%`;
  // Where the period ends: interest moves the line up from the entry drop, as `liquidated` does.
  const liqDrop = r.liqDropEnd;
  const liqOn = liqDrop > 0 && liqDrop <= 0.5;
  const perpOn = perpDrop > 0 && perpDrop <= 0.5;
  const tone = value > 0 ? "text-up" : value < 0 ? "text-down" : "text-ink";
  const moved = signedPct(value / 100, 0);
  const result = r.liquidated ? "liquidated" : `P&L ${signedMoney(r.pnlUsd)}`;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-sm font-medium text-ink-2">
          Price move
        </label>
        <span className="num text-sm font-semibold">
          <span className={tone}>{moved}</span>
          <span className="ml-2 font-medium text-ink-3">
            {symbol} {money(price * (1 + value / 100))}
          </span>
        </span>
      </div>
      <div className="group relative mt-2 h-8">
        <div aria-hidden className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-chip">
          {liqOn && <span className="absolute inset-y-0 left-0 bg-down/20" style={{ width: at(-liqDrop * 100) }} />}
          <span
            className={cn("absolute inset-y-0", value >= 0 ? "bg-up" : "bg-down")}
            style={{ left: at(Math.min(value, 0)), width: `${Math.abs(value)}%` }}
          />
        </div>
        <span aria-hidden className="absolute top-1/2 left-1/2 h-3 w-px -translate-x-1/2 -translate-y-1/2 bg-ink/35" />
        {perpOn && (
          <span
            aria-hidden
            className="absolute top-1/2 h-4 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink/50"
            style={{ left: at(-perpDrop * 100) }}
          />
        )}
        {liqOn && (
          <span
            aria-hidden
            className="absolute top-1/2 h-4 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-down"
            style={{ left: at(-liqDrop * 100) }}
          />
        )}
        <span
          aria-hidden
          className="pointer-events-none absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink shadow-[0_0_10px_rgb(255_255_255/0.6)] light:shadow-dot group-has-[:focus-visible]:ring-2 group-has-[:focus-visible]:ring-ink group-has-[:focus-visible]:ring-offset-2 group-has-[:focus-visible]:ring-offset-panel"
          style={{ left: at(value) }}
        />
        <input
          id={id}
          type="range"
          min={-50}
          max={50}
          step={1}
          value={value}
          aria-valuetext={`${moved}, ${symbol} at ${money(price * (1 + value / 100))}, ${result}`}
          onChange={(e) => onChange(Number(e.target.value))}
          className="ruler-range absolute inset-y-0"
          style={{ left: -12, width: "calc(100% + 24px)" }}
        />
      </div>
      <div aria-hidden className="relative mt-1 h-4 text-[11px] font-medium text-ink-3">
        <span className="num absolute left-0">{MINUS}50%</span>
        <span className="num absolute left-1/2 -translate-x-1/2">0</span>
        <span className="num absolute right-0">+50%</span>
      </div>
      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-medium">
        <span className="flex items-center gap-1.5 text-down">
          <span aria-hidden className="h-2.5 w-0.5 rounded-full bg-down" />
          skate9 liquidation {MINUS}
          {dropPct(liqDrop)}
        </span>
        <span className="flex items-center gap-1.5 text-ink-3">
          <span aria-hidden className="h-2.5 w-0.5 rounded-full bg-ink/50" />
          Perp liquidation {MINUS}
          {dropPct(perpDrop)}
        </span>
      </p>
    </div>
  );
}

/* ---------- The bundle ---------- */

/**
 * The four steps of the one transaction, with the amounts for the inputs. When they change (and once on first view)
 * a dot runs along the rail and each step lights up in turn.
 */
const Bundle = memo(function Bundle({
  equity,
  debt,
  units: qty,
  symbol,
  price,
  leverage,
}: {
  equity: number;
  debt: number;
  units: number;
  symbol: string;
  price: number;
  leverage: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const inView = useInView(box, { once: true, amount: 0.5 });
  const reduced = useReducedMotion();
  const [pulse, setPulse] = useState(0);
  useEffect(() => {
    if (!inView || reduced) return;
    const t = setTimeout(() => setPulse((p) => p + 1), 220);
    return () => clearTimeout(t);
  }, [inView, reduced, symbol, equity, leverage]);

  const usdg = (v: number) => `${v.toLocaleString("en-US", { maximumFractionDigits: v < 100 ? 2 : 0 })} USDG`;
  const steps: { icon: LucideIcon; title: string; value: number; format: (v: number) => string; sub: string }[] = [
    { icon: Wallet, title: "Deposit", value: equity, format: (v) => money(v, v < 100), sub: "from your wallet" },
    { icon: Landmark, title: "Borrow", value: debt, format: usdg, sub: "from Morpho" },
    { icon: Repeat, title: "Swap", value: qty, format: (v) => `→ ${units(v)} ${symbol}`, sub: `at ${money(price)}` },
    { icon: Layers, title: "Supply", value: qty, format: (v) => `${units(v)} ${symbol}`, sub: "as collateral" },
  ];
  return (
    <div ref={box}>
      <ol className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {steps.map((s, i) => (
          <li key={s.title} className="relative flex min-w-0 flex-col gap-2 rounded-tile bg-raised p-3.5 sm:p-4">
            <span className="flex items-center gap-2">
              <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-[9px] bg-chip">
                <s.icon width={14} height={14} />
              </span>
              <span className="text-[13px] font-semibold text-ink-2">
                <span className="sr-only">{i + 1}. </span>
                {s.title}
              </span>
            </span>
            <AnimatedNumber value={s.value} format={s.format} className="truncate text-base font-semibold" />
            <span className="num truncate text-xs font-medium text-ink-3">{s.sub}</span>
            {pulse > 0 && (
              <m.span
                key={pulse}
                aria-hidden
                className="pointer-events-none absolute inset-0 rounded-tile bg-ink/[0.03] ring-1 ring-ink/30 ring-inset"
                initial={{ opacity: 0 }}
                animate={{ opacity: [0, 1, 0] }}
                transition={{ delay: 0.1 + i * 0.2, duration: 0.6, times: [0, 0.3, 1] }}
              />
            )}
          </li>
        ))}
      </ol>
      <div className="mt-3 flex items-center gap-3">
        <span aria-hidden className="relative h-2 flex-1 overflow-hidden">
          <span className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
          {pulse > 0 && (
            <m.span
              key={pulse}
              className="absolute inset-0"
              initial={{ x: "0%", opacity: 0 }}
              animate={{ x: "100%", opacity: [0, 1, 1, 0] }}
              transition={{ duration: 0.95, ease: "linear", opacity: { duration: 0.95, times: [0, 0.08, 0.85, 1] } }}
            >
              <span className="absolute top-1/2 left-0 size-1.5 -translate-y-1/2 rounded-full bg-ink shadow-[0_0_8px_2px_rgb(255_255_255/0.7)] light:shadow-dot" />
            </m.span>
          )}
        </span>
        <span className="text-xs font-semibold whitespace-nowrap text-ink-2">One transaction, all or nothing</span>
      </div>
    </div>
  );
});

/* ---------- Outcome ---------- */

function PnlTile({ r, move, holdLabel, equity }: { r: SimResult; move: number; holdLabel: string; equity: number }) {
  const up = r.pnlUsd >= 0;
  return (
    <div className={cn("rounded-tile border p-4", r.liquidated ? "border-down/25 bg-down/8" : "border-transparent bg-raised")}>
      <p className="text-xs font-medium text-ink-3">
        P&L at {signedPct(move, 0)} after {holdLabel}
      </p>
      {r.liquidated ? (
        <>
          <p className="mt-2 flex h-8 items-center gap-2 text-down">
            <TriangleAlert width={20} height={20} aria-hidden className="shrink-0" />
            <span className="display text-[26px]">Liquidated</span>
          </p>
          <p className="mt-1.5 truncate text-[13px] font-medium text-down/80 light:text-down">
            Lose about {money(equity * r.liqLossPct, false)} ({dropShort(r.liqLossPct)}), more if it gaps
          </p>
        </>
      ) : (
        <>
          <p className="mt-2 flex h-8 items-baseline gap-2.5">
            <AnimatedNumber
              value={r.pnlUsd}
              format={signedMoney}
              className={cn("display truncate text-[26px]", up ? "glow-up text-up" : "text-down")}
            />
            <AnimatedNumber value={r.pnlPct} format={(v) => signedPct(v)} className={cn("text-[15px] font-semibold", up ? "text-up" : "text-down")} />
          </p>
          <p className="mt-1.5 truncate text-[13px] font-medium text-ink-3">After {money(r.interest)} of interest</p>
        </>
      )}
    </div>
  );
}

/** Interest on the borrowed part against funding on the whole position, for the holding period. */
function HoldingCost({ c, holdLabel, debt, exposure }: { c: SimCosts; holdLabel: string; debt: number; exposure: number }) {
  const hid = useId();
  const scale = Math.max(c.loop, c.perpLow, c.perpMid, 1e-9) * 1.08;
  const w = (x: number) => `${Math.max((Math.max(x, 0) / scale) * 100, 1.5)}%`;
  const cheaper = c.save !== null && c.save > 0;
  const verdict = c.save === null ? "Perps pay longs now" : cheaper ? `${Math.round(c.save * 100)}% cheaper` : `${Math.round(-c.save * 100)}% pricier`;
  // Not green when the open and close fees hand the period to perps anyway.
  const green = cheaper && !c.feesFlip;
  const range = Math.abs(c.perpMid - c.perpLow) < 0.005 ? money(c.perpLow) : `${money(c.perpLow)}–${money(c.perpMid)}`;
  return (
    <section aria-labelledby={hid}>
      <div className="flex items-center justify-between gap-3">
        <h3 id={hid} className="text-xs font-medium text-ink-3">
          Holding cost over {holdLabel}
        </h3>
        <span className={cn("text-[13px] font-semibold", green ? "text-up" : "text-ink-2")}>{verdict}</span>
      </div>
      <dl className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5 text-[13px]">
        <div className="contents">
          <dt className="font-semibold">skate9</dt>
          <dd aria-hidden className="relative h-2">
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink transition-[width] duration-300" style={{ width: w(c.loop) }} />
          </dd>
          <dd className="num text-right font-semibold">{money(c.loop)}</dd>
        </div>
        <div className="contents">
          <dt className="font-medium text-ink-2">Perps</dt>
          <dd aria-hidden className="relative h-2">
            <span className="absolute inset-y-0 left-0 rounded-full bg-ink/25 transition-[width] duration-300" style={{ width: w(c.perpLow) }} />
            <span
              className="absolute inset-y-0 rounded-full bg-ink/10 transition-[left,width] duration-300"
              style={{ left: w(c.perpLow), width: `${(Math.max(c.perpMid - c.perpLow, 0) / scale) * 100}%` }}
            />
          </dd>
          <dd className="num text-right font-semibold text-ink-2">{range}</dd>
        </div>
      </dl>
      <p className="mt-2.5 text-xs leading-normal text-ink-3 text-pretty">
        Interest on {money(debt, false)} vs funding on {money(exposure, false)}
        {range.includes("–") ? ", cheapest to median venue." : "."}
        {c.feesFlip && ` Counting trading fees, a perp is cheaper over ${holdLabel}.`}
      </p>
    </section>
  );
}

/** "a 13% drop", "an 8.1% drop", "an 11% drop". */
const article = (pct: string) => (/^(8|11|18)(?!\d)|^8\d(?!\d)/.test(pct) ? "an" : "a");

/** One honest line that follows the inputs. The liquidation drop is the one at the end of the holding period. */
function Takeaway({ r, leverage, movePct, holdLabel }: { r: SimResult; leverage: number; movePct: number; holdLabel: string }) {
  const L = lev(leverage);
  const dropText = dropShort(r.liqDropEnd);
  const drop = <span className="text-down">{dropText}</span>;
  const a = article(dropText);
  // Name the period only when its interest changes the drop as shown.
  const over = dropShort(r.liqDropEnd) !== dropShort(r.liqDrop);
  if (r.liquidated)
    return (
      <>
        <span className="text-down">Liquidated.</span> At {L}
        {over && ` over ${holdLabel}`}, any drop past {drop} liquidates you.
      </>
    );
  const gain = r.pnlPct >= 0;
  const result: ReactNode = <span className={gain ? "text-up" : "text-down"}>{gain ? signedPct(r.pnlPct) : pctTrim(-r.pnlPct)}</span>;
  const first =
    movePct === 0 ? (
      <>
        At {L}, a flat price costs <span className="text-down">{pctTrim(Math.abs(r.pnlPct))}</span> in interest.
      </>
    ) : movePct > 0 ? (
      <>
        At {L}, a +{movePct}% move {gain ? "makes" : "loses"} {result}.
      </>
    ) : (
      <>
        At {L}, {article(String(Math.abs(movePct)))} {Math.abs(movePct)}% drop loses {result}.
      </>
    );
  return (
    <>
      {first} {over ? `Over ${holdLabel}, ${a}` : a === "an" ? "An" : "A"} {drop} drop liquidates you.
    </>
  );
}
