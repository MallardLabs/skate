import { ArrowUpRight, Check, ChevronDown, Fuel, Landmark, Layers, Repeat, Wallet } from "lucide-react";
import { m } from "motion/react";
import { createContext, Fragment, memo, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "../../lib/cn";
import { fmtPrice, fmtUsd } from "../../lib/format";
import { LeverageReadout, LeverageRuler } from "../LeverageRuler";
import { PayoffChart } from "../PayoffChart";
import { AssetMark } from "../ui";
import { DEPOSIT_USD, type TourNumbers } from "./useTourNumbers";

/* The right-hand panel of each step: a small, static piece of the product over the space background. */

const EASE = [0.22, 1, 0.36, 1] as const;

/** "3×", "2.3×". */
export const fmtLevShort = (n: number) => `${Number(n.toFixed(2))}×`;
const pct0 = (n: number) => `${Math.round(n * 100)}%`;

/* ---------- Panel ---------- */

export const PANEL_BG = "var(--tour-panel)";

/** Same seed and field as the app's SpaceBackground (and the mockups), so the panel shows the same sky. */
const STARS = (() => {
  let s = 7;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
  const out: { x: number; y: number; r: number; o: number }[] = [];
  for (let i = 0; i < 170; i++) {
    const big = rnd() < 0.06;
    const r = big ? 1.3 : rnd() < 0.5 ? 0.5 : 0.8;
    const o = big ? 0.9 : 0.15 + rnd() * 0.55;
    const x = Math.round(rnd() * 1440);
    const y = Math.round(rnd() * 900);
    // Only the middle of the field ever shows through the panel.
    if (x > 480 && x < 960 && y > 240) out.push({ x, y, r, o });
  }
  return out;
})();

/** Stars and the planet's horizon (the sun, in light mode), drawn once per open. Sizes and colours: styles.css. */
export const SpaceArt = memo(function SpaceArt() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
      <svg
        width={1440}
        height={900}
        viewBox="0 0 1440 900"
        className="absolute top-[-370px] left-[calc(50%-720px)] max-w-none fill-star sm:top-[-310px]"
      >
        {STARS.map((st, i) => (
          <circle key={i} cx={st.x} cy={st.y} r={st.r} fillOpacity={st.o} />
        ))}
      </svg>
      <div className="tour-corona absolute left-1/2 max-w-none -translate-x-1/2" />
      <div className="tour-atmo absolute left-1/2 aspect-square max-w-none -translate-x-1/2 rounded-full" />
      <div className="tour-planet absolute left-1/2 aspect-square w-[2400px] max-w-none -translate-x-1/2 rounded-full" />
    </div>
  );
});

/* ---------- Fit: scale a vignette down when the panel is smaller than the mockup ---------- */

const PanelSize = createContext<{ w: number; h: number } | null>(null);
export const PanelSizeProvider = PanelSize.Provider;

export function useElementSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setSize((s) => (s && s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

function Fit({ children, padX = 16, padY = 20 }: { children: ReactNode; padX?: number; padY?: number }) {
  const panel = useContext(PanelSize);
  const ref = useRef<HTMLDivElement>(null);
  const own = useElementSize(ref);
  const scale = panel && own && own.w > 0 && own.h > 0 ? Math.min(1, (panel.w - padX * 2) / own.w, (panel.h - padY * 2) / own.h) : 1;
  return (
    <div ref={ref} style={scale < 1 ? { transform: `scale(${Math.max(scale, 0.4)})` } : undefined}>
      {children}
    </div>
  );
}

const card = "w-[316px] rounded-[22px] border border-line bg-panel shadow-[0_24px_48px_rgb(0_0_0/0.7)] light:shadow-dialog";

export function StepVisual({ step, n }: { step: number; n: TourNumbers }) {
  let v: ReactNode;
  if (step === 0) v = <WelcomeVisual n={n} />;
  else if (step === 1) v = <BundleVisual n={n} />;
  else if (step === 2) v = <RiskVisual n={n} />;
  else v = <FaucetVisual />;
  return <Fit>{v}</Fit>;
}

/* ---------- Step 1: the trade widget, at 3× ---------- */

const noop = () => {};

function WelcomeVisual({ n }: { n: TourNumbers }) {
  const { loop, perpMin, perpMax, save } = n.cost;
  const scale = (v: number) => `${Math.min(Math.max(v / perpMax, 0), 1) * 100}%`;
  const perps = Math.round(perpMin * 100) === Math.round(perpMax * 100) ? pct0(perpMax) : `${Math.round(perpMin * 100)}–${pct0(perpMax)}`;
  return (
    <div className={cn(card, "flex flex-col gap-1 p-4")}>
      <div className="flex">
        <div className="flex h-10 items-center gap-2.5 rounded-full border border-line bg-raised py-[5px] pr-3.5 pl-[5px]">
          <AssetMark symbol={n.symbol} size={30} />
          <span className="text-base font-semibold">{n.symbol}</span>
          {n.price !== null && <span className="num text-sm font-medium text-ink-2">{fmtPrice(n.price)}</span>}
          <ChevronDown width={16} height={16} className="text-ink-2" />
        </div>
      </div>
      <div className="flex flex-col items-center gap-4 px-1 pt-3.5 pb-2.5">
        <LeverageReadout value={n.lev} />
        <LeverageRuler className="w-full" value={n.lev} onChange={noop} max={n.cap} label="Example leverage" />
      </div>
      <div className="flex flex-col gap-2.5 border-t border-line pt-3.5 pb-0.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-ink-3">Cost per year</span>
          <span className={cn("text-[13px] font-semibold", save > 0 ? "text-up" : "text-ink-2")}>
            {save > 0 ? `${pct0(save)} cheaper` : `${pct0(-save)} pricier`}
          </span>
        </div>
        <CostBar name="skate9" value={`${(loop * 100).toFixed(1)}%`} to={scale(loop)} strong />
        <CostBar name="Perps" value={perps} to={scale(perpMin)} range={scale(perpMin)} />
      </div>
    </div>
  );
}

function CostBar({ name, value, to, range, strong }: { name: string; value: string; to: string; range?: string; strong?: boolean }) {
  return (
    <div className="flex items-center gap-3 text-[13px]">
      <span className={cn("w-[52px] shrink-0", strong ? "font-semibold text-ink" : "font-medium text-ink-2")}>{name}</span>
      <span className="relative h-2 flex-1">
        {range && <span className="absolute inset-y-0 right-0 rounded bg-ink/10" style={{ left: `calc(${range} - 4px)` }} />}
        <m.span
          className={cn("absolute inset-y-0 left-0 origin-left rounded", strong ? "bg-ink" : "bg-ink/20")}
          style={{ width: to }}
          initial={{ scaleX: 0 }}
          animate={{ scaleX: 1 }}
          transition={{ duration: 0.7, delay: 0.15, ease: EASE }}
        />
      </span>
      <span className={cn("num w-[60px] shrink-0 text-right font-semibold", strong ? "text-ink" : "text-ink-2")}>{value}</span>
    </div>
  );
}

/* ---------- Step 2: one bundle ---------- */

function BundleVisual({ n }: { n: TourNumbers }) {
  const notional = DEPOSIT_USD * n.lev;
  const usd = (v: number) => `${Math.round(v).toLocaleString("en-US")} USDG`;
  const steps = [
    { icon: Wallet, title: "Deposit", sub: usd(DEPOSIT_USD) },
    { icon: Landmark, title: "Borrow", sub: usd(notional - DEPOSIT_USD) },
    { icon: Repeat, title: "Swap", sub: n.price ? `→ ${(notional / n.price).toFixed(2)} ${n.symbol}` : `→ ${n.symbol}` },
    { icon: Layers, title: "Supply", sub: "as collateral" },
  ];
  return (
    <div className="flex w-[316px] flex-col gap-3.5">
      <ol className={cn(card, "flex flex-col p-2")}>
        {steps.map(({ icon: Icon, title, sub }, i) => (
          <Fragment key={title}>
            {i > 0 && (
              <m.li
                aria-hidden
                className="ml-[25px] h-2.5 w-px origin-top bg-line-strong"
                initial={{ scaleY: 0 }}
                animate={{ scaleY: 1 }}
                transition={{ duration: 0.25, delay: 0.1 + i * 0.07, ease: EASE }}
              />
            )}
            <m.li
              className="flex items-center gap-3 p-2.5"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, delay: 0.05 + i * 0.07, ease: EASE }}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-chip">
                <Icon width={16} height={16} />
              </span>
              <span className="flex-1 text-[15px] font-semibold">{title}</span>
              <span className="num text-[13px] font-medium text-ink-3">{sub}</span>
            </m.li>
          </Fragment>
        ))}
      </ol>
      <div className="flex items-center gap-2.5 px-2">
        <span className="h-px flex-1 bg-line-strong" />
        <span className="text-xs font-semibold whitespace-nowrap text-ink-2">Morpho Bundler3, all or nothing</span>
        <span className="h-px flex-1 bg-line-strong" />
      </div>
    </div>
  );
}

/* ---------- Step 3: payoff ---------- */

function RiskVisual({ n }: { n: TourNumbers }) {
  const price = n.price ?? 100;
  const notional = DEPOSIT_USD * n.lev;
  const liq = price * (1 - n.drop);
  return (
    <div className={cn(card, "flex flex-col gap-3.5 px-4 pt-4 pb-3.5")}>
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold">Payoff</span>
        <span className="text-[13px] font-medium text-ink-3">
          {fmtLevShort(n.lev)} {n.symbol}
        </span>
      </div>
      <PayoffChart symbol={n.symbol} price={price} equityUsd={DEPOSIT_USD} leverage={n.lev} liqPrice={liq} defaultMove={0.2} />
      <dl className="flex flex-col gap-2.5 border-t border-line pt-3 text-[13px]">
        <Row k="Long" v={`${(notional / price).toFixed(2)} ${n.symbol}`} sub={fmtUsd(notional, { cents: false })} />
        <Row k="Liquidation" v={fmtPrice(liq)} sub={`−${pct0(n.drop)}`} />
      </dl>
    </div>
  );
}

function Row({ k, v, sub }: { k: string; v: string; sub: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="font-medium text-ink-2">{k}</dt>
      <dd className="flex items-center gap-1.5">
        <span className="num font-semibold">{v}</span>
        <span className="num font-medium text-ink-3">{sub}</span>
      </dd>
    </div>
  );
}

/* ---------- Step 4: the faucet ---------- */

const FAUCET = [
  { symbol: "USDG", balance: "2,450.00", mint: "+10,000" },
  { symbol: "NVDA", balance: "0.00", mint: "+50" },
  { symbol: "cbBTC", balance: "0.0700", mint: null },
  { symbol: "MSTR", balance: "5.12", mint: "+25" },
];

function FaucetVisual() {
  return (
    <div className={cn(card, "flex flex-col gap-2 px-3 pt-3.5 pb-3")}>
      <div className="flex items-center justify-between gap-2.5 px-1.5 pt-1 pb-2.5">
        <span className="text-base font-semibold">Faucet</span>
      </div>
      <ul className="rounded-[18px] bg-raised p-1.5">
        {FAUCET.map((t) => (
          <li key={t.symbol} className="flex items-center gap-3 p-2.5">
            <AssetMark symbol={t.symbol} size={36} />
            <span className="flex flex-1 flex-col gap-0.5">
              <span className="text-[15px] leading-tight font-semibold">{t.symbol}</span>
              <span className="num text-[13px] leading-tight font-medium text-ink-3">{t.balance}</span>
            </span>
            {t.mint ? (
              <span className="num rounded-full bg-ink px-3.5 py-2 text-[13px] leading-none font-semibold text-void">{t.mint}</span>
            ) : (
              <span className="flex items-center gap-1.5 px-1.5 text-[13px] font-semibold text-ink-2">
                <Check width={14} height={14} className="text-up" />
                Minted
              </span>
            )}
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-3 rounded-[18px] border border-line px-4 py-3.5">
        <Fuel width={18} height={18} className="text-ink-2" />
        <span className="flex-1 text-sm font-medium text-ink-2">Need gas?</span>
        <span className="flex items-center gap-1 text-sm font-semibold">
          Get ETH
          <ArrowUpRight width={14} height={14} />
        </span>
      </div>
    </div>
  );
}
