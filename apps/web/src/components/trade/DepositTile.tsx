import { Link } from "@tanstack/react-router";
import { ArrowRight, Check, ChevronDown, Wallet } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { formatUnits } from "viem";
import { cn } from "../../lib/cn";
import { cleanDecimal, fmtToken, fmtUsd } from "../../lib/format";
import { loanName, marketMeta } from "../../lib/skate";
import { AssetMark, Popover } from "../ui";
import type { DepositAsset, Trade } from "./useTrade";

/** "1234567.5" → "1,234,567.5", keeping whatever the user typed after the point. */
const group = (s: string) => {
  const [i = "", f] = s.split(".");
  const int = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return f === undefined ? int : `${int}.${f}`;
};

/** Balances: cents for the loan token (USDG, USDC), up to 4 decimals for the asset. */
const fmtBalance = (raw: bigint, decimals: number, usd: boolean) =>
  usd
    ? Number(formatUnits(raw, decimals)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : fmtToken(raw, decimals, 4);

export function DepositTile({ t }: { t: Trade }) {
  const { token, balance } = t;
  const errId = useId();
  const input = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  // The selection just before each edit, so a refused keystroke can put it back.
  const before = useRef<[number, number] | null>(null);
  const display = group(t.amount);
  const isUsd = token.symbol === t.market.loan.symbol;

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

  // The native event (React's onBeforeInput misses some edits): it fires before every change to the text.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const onBefore = () => {
      before.current = [el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length];
    };
    el.addEventListener("beforeinput", onBefore);
    return () => el.removeEventListener("beforeinput", onBefore);
  }, []);

  const size = display.length > 13 ? "text-[22px]" : display.length > 9 ? "text-[28px]" : "text-[36px]";

  return (
    <div className="rounded-tile bg-raised p-4 transition-shadow focus-within:ring-1 focus-within:ring-line-strong">
      <span className="text-sm font-medium text-ink-2">Deposit</span>
      <div className="mt-1 flex items-center justify-between gap-3">
        <input
          ref={input}
          aria-label={`Amount of ${token.symbol}`}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          placeholder="0"
          value={display}
          aria-invalid={t.overBalance}
          aria-describedby={t.overBalance ? errId : undefined}
          onChange={(e) => {
            const raw = e.target.value;
            const v = cleanDecimal(raw);
            if ((v === "" && raw.trim() !== "") || (v.split(".")[1]?.length ?? 0) > token.decimals) {
              // Refused: React puts the old value back, which drops the selection. Put it back too, so a keystroke
              // after select-all still replaces the text.
              const el = e.target;
              const sel = before.current;
              if (sel) queueMicrotask(() => document.activeElement === el && el.setSelectionRange(sel[0], sel[1]));
              return;
            }
            caret.current = raw.slice(0, e.target.selectionStart ?? raw.length).replace(/,/g, "").length;
            t.setAmount(v);
          }}
          className={cn(
            "num h-[47px] w-full min-w-0 flex-1 bg-transparent font-semibold tracking-[-1px] outline-none placeholder:text-ink-3",
            size,
            t.overBalance ? "text-down" : "text-ink",
          )}
        />
        <TokenSelect t={t} />
      </div>
      <div className="mt-1 flex min-h-5 items-center justify-between gap-3 text-[13px] font-medium">
        <span className="num truncate text-ink-2">{fmtUsd(t.equityUsd, { cents: true })}</span>
        {balance !== undefined && (
          <span className={cn("flex shrink-0 items-center gap-1.5", t.overBalance ? "text-down" : "text-ink-2")}>
            <Wallet width={14} height={14} aria-hidden className={t.overBalance ? "text-down" : "text-ink-3"} />
            <span className="sr-only">Balance</span>
            <span className="num">{fmtBalance(balance, token.decimals, isUsd)}</span>
            <button
              type="button"
              aria-label={`Use full balance of ${token.symbol}`}
              disabled={balance === 0n}
              onClick={() => t.setAmount(fmtToken(balance, token.decimals, token.decimals).replace(/,/g, ""))}
              className="hit pointer-coarse:relative rounded-md bg-chip px-[7px] py-0.5 text-xs font-semibold text-ink transition-colors hover:bg-chip-hover disabled:text-ink-3"
            >
              Max
            </button>
          </span>
        )}
      </div>
      {t.overBalance && (
        <div className="mt-2 flex items-center justify-between gap-3 text-[13px] font-medium">
          <span id={errId} role="alert" className="text-down">
            More than your balance
          </span>
          <Link to="/faucet" className="inline-flex shrink-0 items-center gap-1 font-semibold text-ink hover:underline">
            Get {token.symbol}
            <ArrowRight width={14} height={14} aria-hidden className="text-ink-2" />
          </Link>
        </div>
      )}
      {!t.overBalance && balance === 0n && (
        <p className="mt-2 text-[13px] font-medium text-ink-2">
          No {token.symbol} yet?{" "}
          <Link to="/faucet" className="font-semibold text-ink hover:underline">
            Get test tokens
          </Link>
        </p>
      )}
    </div>
  );
}

/** The loan token (USDG, USDC) ↔ the market's asset. */
function TokenSelect({ t }: { t: Trade }) {
  const [open, setOpen] = useState(false);
  const options: { value: DepositAsset; symbol: string; name: string; balance?: bigint; decimals: number }[] = [
    { value: "loan", symbol: t.market.loan.symbol, name: loanName(t.market.loan.symbol), balance: t.wallet?.loanBalance, decimals: t.market.loan.decimals },
    {
      value: "collateral",
      symbol: t.market.collateral.symbol,
      name: marketMeta(t.market.symbol).name,
      balance: t.wallet?.collateralBalance,
      decimals: t.market.collateral.decimals,
    },
  ];
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Deposit token: ${t.token.symbol}`}
        onClick={() => setOpen(!open)}
        className="flex h-10 items-center gap-2 rounded-full bg-chip py-1.5 pr-3 pl-1.5 transition-colors hover:bg-chip-hover"
      >
        <AssetMark symbol={t.token.symbol} size={28} />
        <span className="text-base font-semibold">{t.token.symbol}</span>
        <ChevronDown width={16} height={16} aria-hidden className={cn("text-ink-2 transition-transform duration-200", open && "rotate-180")} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} className="w-[236px]">
        <ul role="listbox" aria-label="Deposit token">
          {options.map((o) => {
            const active = o.value === t.asset;
            return (
              <li key={o.value} role="option" aria-selected={active}>
                <button
                  type="button"
                  onClick={() => {
                    if (!active) t.setAsset(o.value);
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-3 rounded-[14px] px-3 py-2.5 text-left transition-colors hover:bg-raised"
                >
                  <AssetMark symbol={o.symbol} size={28} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold">{o.symbol}</span>
                    <span className="num block truncate text-xs font-medium text-ink-3">
                      {o.balance !== undefined ? fmtBalance(o.balance, o.decimals, o.value === "loan") : o.name}
                    </span>
                  </span>
                  {active && <Check width={16} height={16} aria-hidden className="text-ink" />}
                </button>
              </li>
            );
          })}
        </ul>
      </Popover>
    </div>
  );
}
