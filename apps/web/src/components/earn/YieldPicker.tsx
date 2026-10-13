import { leverageLimits, type MarketSnapshot, type SkateMarket } from "@skate/sdk";
import { ArrowDown, ArrowLeft, Info } from "lucide-react";
import { m } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { netApy } from "../../lib/earn";
import { paidBorrowApy } from "../../lib/compare";
import { fmtLev, fmtPrice } from "../../lib/format";
import { marketMeta } from "../../lib/skate";
import type { NativeYield } from "../../lib/yields";
import { AssetMark } from "../ui";
import { fmtApy } from "./fmt";

interface Row {
  symbol: string;
  issuer: string;
  price: number | null;
  max: number;
  apy: number | null;
}

/**
 * The widget's list of yield markets, best net APY at max leverage first. The list takes focus: arrows move, Enter
 * picks, Escape goes back.
 */
export function YieldPicker({
  markets,
  snaps,
  yields,
  current,
  onSelect,
  onBack,
}: {
  markets: SkateMarket[];
  snaps: Record<string, MarketSnapshot> | undefined;
  yields: (symbol: string) => NativeYield;
  current: string;
  onSelect: (symbol: string) => void;
  onBack: () => void;
}) {
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  const rows = useMemo<Row[]>(
    () =>
      markets
        .map((mk) => {
          const snap = snaps?.[mk.symbol];
          const max = Math.floor(leverageLimits(mk.params.lltv).recommendedMax * 10) / 10;
          return {
            symbol: mk.symbol,
            issuer: marketMeta(mk.symbol).issuer ?? marketMeta(mk.symbol).name,
            price: snap?.priceUsd ?? null,
            max,
            apy: snap ? netApy(yields(mk.symbol).apy, paidBorrowApy(snap), max) : null,
          };
        })
        .sort((a, b) => (b.apy ?? -Infinity) - (a.apy ?? -Infinity)),
    [markets, snaps, yields],
  );

  const [activeSym, setActiveSym] = useState(current);
  const activeIdx = Math.max(
    0,
    rows.findIndex((r) => r.symbol === activeSym),
  );
  const active = rows[activeIdx];
  const optId = (s: string) => `${id}-opt-${s}`;

  useEffect(() => {
    list.current?.focus({ preventScroll: true });
  }, []);

  const move = (to: number) => {
    const next = rows[(to + rows.length) % rows.length];
    if (next) setActiveSym(next.symbol);
  };

  return (
    <div
      className="flex flex-col gap-3"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onBack();
        }
      }}
    >
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          aria-label="Back"
          onClick={onBack}
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-raised transition-colors hover:bg-chip"
        >
          <ArrowLeft width={18} height={18} aria-hidden />
        </button>
        <h2 className="text-base font-semibold">Select market</h2>
      </div>

      <div aria-hidden className="flex gap-3 px-3 pt-1 text-xs font-medium text-ink-3">
        <span className="flex-1">Market</span>
        <span className="w-12 text-right">Max</span>
        <span className="flex w-16 items-center justify-end gap-[3px]">
          Net APY
          <ArrowDown width={12} height={12} />
        </span>
      </div>

      <ul
        ref={list}
        role="listbox"
        tabIndex={0}
        aria-label="Yield markets"
        aria-activedescendant={active ? optId(active.symbol) : undefined}
        onKeyDown={(e) => {
          const to = { ArrowDown: activeIdx + 1, ArrowUp: activeIdx - 1, Home: 0, End: rows.length - 1 }[e.key];
          if (to !== undefined) {
            e.preventDefault();
            move(to);
          } else if ((e.key === "Enter" || e.key === " ") && active) {
            e.preventDefault();
            onSelect(active.symbol);
          }
        }}
        className="-m-1 flex flex-col gap-0.5 rounded-[16px] p-1"
      >
        {rows.map((r, i) => {
          const selected = r.symbol === current;
          return (
            <m.li
              key={r.symbol}
              id={optId(r.symbol)}
              role="option"
              aria-selected={r.symbol === active?.symbol}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: Math.min(i, 10) * 0.03, duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              onClick={() => onSelect(r.symbol)}
              onPointerMove={() => r.symbol !== activeSym && setActiveSym(r.symbol)}
              className={cn(
                "flex cursor-pointer items-center gap-3 rounded-[14px] border px-3 py-2.5 transition-colors",
                selected ? "border-line-strong bg-raised" : "border-transparent",
                !selected && r.symbol === active?.symbol && "bg-raised/60",
              )}
            >
              <AssetMark symbol={r.symbol} size={36} />
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-semibold">{r.symbol}</span>
                <span className="num flex gap-2 text-xs font-medium text-ink-3">
                  <span className="truncate">{r.issuer}</span>
                  <span className="shrink-0">{r.price === null ? "—" : fmtPrice(r.price, 4)}</span>
                </span>
              </span>
              <span className="num w-12 text-right text-sm font-semibold">{fmtLev(r.max, 1)}</span>
              <span className={cn("num w-16 text-right text-sm font-semibold", r.apy !== null && r.apy > 0 ? "text-up" : "text-ink-3")}>
                {r.apy === null ? "—" : fmtApy(r.apy)}
              </span>
            </m.li>
          );
        })}
      </ul>

      <p className="flex items-center gap-2 px-3 text-xs font-medium text-ink-3">
        <Info width={14} height={14} aria-hidden className="shrink-0" />
        Net APY at max leverage, today's rates.
      </p>
    </div>
  );
}
