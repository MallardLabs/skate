import { useId, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { cleanDecimal } from "../lib/format";

export function AmountInput({
  label,
  value,
  onChange,
  symbol,
  balanceText,
  onMax,
  usdText,
  error,
  adornment,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  symbol: string;
  balanceText?: string;
  onMax?: () => void;
  usdText?: string;
  error?: string | null;
  adornment?: ReactNode;
}) {
  const id = useId();
  const errId = `${id}-err`;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-sm font-medium text-ink-2">
          {label}
        </label>
        {balanceText && (
          <span className="text-xs text-ink-3">
            Balance <span className="num text-ink-2">{balanceText}</span>
            {onMax && (
              <button
                type="button"
                onClick={onMax}
                className="ml-2 rounded px-1.5 py-0.5 font-semibold text-blue hover:bg-blue-wash"
                aria-label={`Use full balance of ${symbol}`}
              >
                Max
              </button>
            )}
          </span>
        )}
      </div>
      <div
        className={cn(
          "mt-1.5 flex items-center gap-3 rounded-control border bg-ice px-3.5 py-2.5 focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-blue",
          error ? "border-red" : "border-line",
        )}
      >
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          value={value}
          onChange={(e) => {
            const v = cleanDecimal(e.target.value);
            if (v !== "" || e.target.value === "") onChange(v);
          }}
          aria-invalid={!!error}
          aria-describedby={error ? errId : undefined}
          className="num min-w-0 flex-1 bg-transparent text-2xl text-ink outline-none placeholder:text-ink-3/60"
        />
        {adornment ?? <span className="text-sm font-semibold text-ink-2">{symbol}</span>}
      </div>
      <div className="mt-1 flex min-h-5 items-center justify-between gap-3 text-xs">
        {error ? (
          <span id={errId} className="text-red" role="alert">
            {error}
          </span>
        ) : (
          <span className="num text-ink-3">{usdText}</span>
        )}
      </div>
    </div>
  );
}
