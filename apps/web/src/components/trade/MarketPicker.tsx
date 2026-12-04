import { leverageLimits, marketKey, marketLabel, type MarketSnapshot, type SkateMarket, type VenueFunding } from "@skate/sdk";
import { ArrowDownWideNarrow, ArrowLeft, Search } from "lucide-react";
import { m } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { TABBAR_GAP, tabBarReach } from "../../lib/tabBar";
import { fmtLev, fmtPrice, fmtUsd } from "../../lib/format";
import { FUNDING_ASSET, marketMeta, type MarketKind } from "../../lib/skate";
import { AssetMark, Segmented } from "../ui";
import { fmtPct0, marketSavings } from "./lib";

type Kind = "all" | "stock" | "crypto" | "index";
type Sort = "savings" | "max";

interface Row {
  /** The market's key (marketKey): what's picked. */
  key: string;
  /** The collateral's symbol: its mark. */
  symbol: string;
  /** What the row's title says: the symbol, or with its curator ("NVDA Galaxy"). */
  label: string;
  /** Under the title: the asset's name, or a curator's market's LLTV ("62.5% LLTV"), as several share the asset. */
  name: string;
  kind: MarketKind;
  index: boolean;
  price: number | null;
  max: number;
  /** USD the market can still lend (null until its snapshot loads). */
  borrow: number | null;
  save: number | null;
}

/** "62.5% LLTV" from a WAD LLTV. */
export const lltvText = (lltv: bigint) => `${Number((Number(lltv) / 1e16).toFixed(1))}% LLTV`;

/**
 * The widget's market list: search, stock/crypto filter, sorted by what skate9 saves at 3× (against the cheapest
 * perp). Works as a combobox: type to filter, arrows to move, Enter to pick, Escape to go back. Rows are markets, by
 * key: a curator's market on an asset another market lends against too shows its curator and LLTV.
 */
export function MarketPicker({
  markets,
  snaps,
  funding,
  current,
  onSelect,
  onBack,
}: {
  markets: SkateMarket[];
  snaps: Record<string, MarketSnapshot> | undefined;
  funding: Record<string, VenueFunding[]> | undefined;
  /** The selected market's key. */
  current: string;
  onSelect: (key: string) => void;
  onBack: () => void;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const input = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [sort, setSort] = useState<Sort>("savings");

  const rows = useMemo<Row[]>(
    () =>
      markets.map((mk) => {
        const key = marketKey(mk);
        const snap = snaps?.[key];
        const meta = marketMeta(mk.symbol);
        // Several markets on one asset are told apart by curator and LLTV; the only one reads as the asset.
        const shared = markets.some((x) => x !== mk && x.symbol === mk.symbol);
        const s = snap ? marketSavings(mk, snap, funding?.[FUNDING_ASSET[mk.symbol] ?? ""]) : null;
        return {
          key,
          symbol: mk.symbol,
          label: shared ? marketLabel(mk) : mk.symbol,
          name: shared && mk.curator ? lltvText(mk.params.lltv) : meta.name,
          kind: meta.kind,
          index: !!meta.index,
          price: snap?.priceUsd ?? null,
          max: leverageLimits(mk.params.lltv).recommendedMax,
          borrow: snap ? Number(snap.liquidity) / 10 ** mk.loan.decimals : null,
          save: s?.save ?? null,
        };
      }),
    [markets, snaps, funding],
  );

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows
      .filter((r) => kind === "all" || (kind === "index" ? r.index : r.kind === kind && !r.index))
      .filter((r) => !needle || r.label.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle) || marketMeta(r.symbol).name.toLowerCase().includes(needle))
      .sort((a, b) => (sort === "max" ? b.max - a.max : (b.save ?? -Infinity) - (a.save ?? -Infinity)));
  }, [rows, q, kind, sort]);

  const [activeKey, setActiveKey] = useState(current);
  const activeIdx = Math.max(
    0,
    shown.findIndex((r) => r.key === activeKey),
  );
  const active = shown[activeIdx];
  const optId = (k: string) => `${id}-opt-${k}`;
  const activeOpt = active ? optId(active.key) : undefined;

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  // Keep the active row visible inside the list (scrolling only the list, never the page).
  const list = useRef<HTMLUListElement>(null);
  // The bottom fade only when there's more to scroll to.
  const [scrolls, setScrolls] = useState(false);
  // Phones: the list ends above the tab bar (scrolling inside), so no row sits under it; never under three rows' height.
  const [fit, setFit] = useState<number | null>(null);
  useEffect(() => {
    const ul = list.current;
    if (!ul) return;
    const measure = () => {
      const reach = tabBarReach();
      // The card's bottom padding and border sit under the list.
      const room = window.innerHeight - reach - TABBAR_GAP - 18 - ul.getBoundingClientRect().top;
      setFit(reach ? Math.max(Math.floor(room), 186) : null);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  useEffect(() => {
    const ul = list.current;
    if (!ul) return;
    // From layout, not scrollHeight: the rows rise in with a transform, which scrollHeight counts as overflow and
    // which left a padded, empty gap under a short list.
    const ro = new ResizeObserver(() => {
      const last = ul.lastElementChild as HTMLElement | null;
      const bottom = last ? last.offsetTop - ul.offsetTop + last.offsetHeight : 0;
      setScrolls(bottom > ul.clientHeight - parseFloat(getComputedStyle(ul).paddingBottom) + 1);
    });
    ro.observe(ul);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const ul = list.current;
    const el = activeOpt ? document.getElementById(activeOpt) : null;
    if (!ul || !el) return;
    const top = el.offsetTop - ul.offsetTop;
    const fade = 32;
    if (top < ul.scrollTop) ul.scrollTop = top;
    else if (top + el.offsetHeight > ul.scrollTop + ul.clientHeight - fade) ul.scrollTop = top + el.offsetHeight - ul.clientHeight + fade;
  }, [activeOpt]);

  const move = (d: number) => {
    if (!shown.length) return;
    const next = shown[(activeIdx + d + shown.length) % shown.length];
    if (next) setActiveKey(next.key);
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
          className="hit pointer-coarse:relative flex size-9 shrink-0 items-center justify-center rounded-full bg-raised transition-colors hover:bg-chip"
        >
          <ArrowLeft width={18} height={18} aria-hidden />
        </button>
        <h2 className="text-base font-semibold">Select market</h2>
      </div>

      {/* Filled with no border, as in the design: it's focused whenever the list is open, and the caret shows it. */}
      <label className="flex h-11 items-center gap-2.5 rounded-[14px] bg-raised px-3.5">
        <Search width={16} height={16} aria-hidden className="shrink-0 text-ink-3" />
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label="Search markets"
          aria-expanded
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeOpt}
          placeholder="Search"
          autoComplete="off"
          spellCheck={false}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              move(e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Enter" && active) {
              e.preventDefault();
              onSelect(active.key);
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-[15px] font-medium pointer-coarse:text-base text-ink outline-none placeholder:text-ink-3 [&::-webkit-search-cancel-button]:hidden"
        />
      </label>

      <div className="flex items-center justify-between gap-3">
        <Segmented
          label="Market type"
          size="sm"
          tone="soft"
          value={kind}
          onChange={setKind}
          className="bg-transparent p-0"
          options={[
            { value: "all" as const, label: "All" },
            { value: "stock" as const, label: "Stocks" },
            // Only the kinds this network lists.
            ...(rows.some((r) => r.kind === "crypto") ? [{ value: "crypto" as const, label: "Crypto" }] : []),
            ...(rows.some((r) => r.index) ? [{ value: "index" as const, label: "Index" }] : []),
          ]}
        />
        <button
          type="button"
          onClick={() => setSort(sort === "savings" ? "max" : "savings")}
          aria-label={`Sorted by ${sort === "savings" ? "savings" : "max leverage"}. Change sort`}
          className="inline-flex items-center gap-1 rounded-full px-1 text-[13px] font-semibold text-ink-2 hover:text-ink"
        >
          {sort === "savings" ? "Savings" : "Max"}
          <ArrowDownWideNarrow width={14} height={14} aria-hidden />
        </button>
      </div>

      <div aria-hidden className="flex gap-3 px-3 pt-1 text-xs font-medium text-ink-3">
        <span className="flex-1">Market</span>
        <span className="w-12 text-right">Max</span>
        <span className="w-14 text-right">Borrow</span>
        <span className="w-14 text-right">Saves</span>
      </div>

      <div className="relative">
        <ul
          ref={list}
          id={listId}
          role="listbox"
          aria-label="Markets"
          style={fit === null ? undefined : { maxHeight: `min(${fit}px, 400px)` }}
          className={cn(
            "-mx-1 flex max-h-[min(400px,52dvh)] flex-col gap-0.5 overflow-y-auto overscroll-contain px-1 [scrollbar-width:thin]",
            scrolls && "pb-8",
          )}
        >
          {shown.map((r, i) => {
            const selected = r.key === current;
            return (
              <m.li
                key={r.key}
                id={optId(r.key)}
                role="option"
                aria-selected={r.key === active?.key}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(i, 10) * 0.03, duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                onClick={() => onSelect(r.key)}
                onPointerMove={() => r.key !== activeKey && setActiveKey(r.key)}
                className={cn(
                  "flex cursor-pointer items-center gap-3 rounded-[14px] border px-3 py-2.5 transition-colors",
                  selected ? "border-line-strong bg-raised" : "border-transparent",
                  !selected && r.key === active?.key && "bg-ink/[0.04]",
                )}
              >
                <AssetMark symbol={r.symbol} size={36} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-semibold">{r.label}</span>
                  <span className="num flex gap-2 text-xs font-medium text-ink-3">
                    <span className="truncate">{r.name}</span>
                    <span className="shrink-0">{r.price === null ? "—" : fmtPrice(r.price)}</span>
                  </span>
                </span>
                <span className="num w-12 text-right text-sm font-semibold">{fmtLev(Math.floor(r.max * 10) / 10, 1)}</span>
                <span className="num w-14 text-right text-sm font-semibold text-ink-2">
                  {r.borrow === null ? "—" : fmtUsd(r.borrow, { compact: true })}
                </span>
                <span className={cn("num w-14 text-right text-sm font-semibold", r.save !== null && r.save > 0 ? "text-up" : "text-ink-3")}>
                  {r.save !== null && r.save > 0 ? fmtPct0(r.save) : "—"}
                </span>
              </m.li>
            );
          })}
          {!shown.length && <li className="px-3 py-6 text-center text-sm text-ink-2">No markets match.</li>}
        </ul>
        {scrolls && <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-panel to-transparent" />}
      </div>
    </div>
  );
}
