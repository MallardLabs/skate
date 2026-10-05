import { useId, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { AlertIcon, InfoIcon, Spinner } from "./icons";

export function Panel({ className, children, as: As = "section", ...rest }: {
  className?: string;
  children: ReactNode;
  as?: "section" | "div" | "article" | "aside";
} & Record<string, unknown>) {
  return (
    <As className={cn("rounded-panel border border-line bg-sheet", className)} {...rest}>
      {children}
    </As>
  );
}

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg";

export const buttonClass = (variant: Variant = "primary", size: Size = "md", className?: string) =>
  cn(
    "inline-flex items-center justify-center gap-2 rounded-control font-semibold wide whitespace-nowrap transition-colors duration-150 disabled:opacity-50",
    size === "sm" && "h-9 px-3 text-sm",
    size === "md" && "h-11 px-4 text-[15px]",
    size === "lg" && "h-13 px-5 text-base",
    variant === "primary" && "bg-blue text-on-blue hover:bg-blue-strong",
    variant === "secondary" && "border border-line-strong bg-sheet text-ink hover:bg-sunk",
    variant === "ghost" && "text-ink-2 hover:bg-sunk hover:text-ink",
    variant === "danger" && "bg-red text-white hover:opacity-90 dark:text-ice",
    className,
  );

export function Button({
  variant = "primary",
  size = "md",
  loading,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size; loading?: boolean }) {
  return (
    <button type="button" {...rest} className={buttonClass(variant, size, className)}>
      {loading && <Spinner />}
      {children}
    </button>
  );
}

/** Radio-group segmented control: native radios give arrow-key navigation for free. */
export function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange,
  className,
  size = "md",
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
  className?: string;
  size?: "sm" | "md";
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className={cn("inline-flex rounded-control bg-sunk p-1", className)}>
      {options.map((o) => (
        <label
          key={String(o.value)}
          className={cn(
            "relative flex flex-1 items-center justify-center rounded-[7px] px-3 text-center font-medium whitespace-nowrap select-none",
            size === "md" ? "h-9 text-sm" : "h-7 text-[13px]",
            "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-blue",
            o.value === value ? "bg-sheet text-ink shadow-sm" : "text-ink-2 hover:text-ink",
            o.disabled && "cursor-not-allowed opacity-40",
          )}
        >
          <input
            type="radio"
            name={name}
            className="sr-only"
            checked={o.value === value}
            disabled={o.disabled}
            onChange={() => onChange(o.value)}
          />
          {o.label}
        </label>
      ))}
    </div>
  );
}

export function Stat({
  label,
  value,
  sub,
  className,
  tone,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  className?: string;
  tone?: "danger" | "warn" | "good";
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-[13px] text-ink-3">{label}</dt>
      <dd
        className={cn(
          "num mt-0.5 truncate text-[15px] text-ink",
          tone === "danger" && "text-red",
          tone === "warn" && "text-amber",
          tone === "good" && "text-blue",
        )}
      >
        {value}
      </dd>
      {sub && <dd className="mt-0.5 text-xs text-ink-3">{sub}</dd>}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={cn("block animate-pulse rounded-md bg-sunk", className)} />;
}

export function Notice({
  tone = "info",
  title,
  children,
  className,
  action,
}: {
  tone?: "info" | "warn" | "danger";
  title: ReactNode;
  children?: ReactNode;
  className?: string;
  action?: ReactNode;
}) {
  const Icon = tone === "info" ? InfoIcon : AlertIcon;
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={cn(
        "flex gap-3 rounded-control border px-4 py-3 text-sm",
        tone === "info" && "border-line bg-sunk text-ink",
        tone === "warn" && "border-amber/40 bg-amber-wash text-ink",
        tone === "danger" && "border-red/40 bg-red-wash text-ink",
        className,
      )}
    >
      <Icon
        className={cn(
          "mt-0.5 shrink-0",
          tone === "info" && "text-ink-2",
          tone === "warn" && "text-amber",
          tone === "danger" && "text-red",
        )}
      />
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-pretty">{title}</p>
        {children && <div className="mt-1 text-ink-2 text-pretty">{children}</div>}
        {action && <div className="mt-2.5">{action}</div>}
      </div>
    </div>
  );
}

/** Ticker monogram. Stocks get a filled puck, crypto an outlined one: a second cue besides the label. */
export function AssetMark({ symbol, kind, size = "md" }: { symbol: string; kind?: "crypto" | "stock"; size?: "sm" | "md" | "lg" }) {
  const text = symbol === "cbBTC" ? "₿" : symbol === "USDG" ? "$" : symbol.slice(0, 2);
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-bold wide",
        size === "sm" && "size-7 text-[11px]",
        size === "md" && "size-10 text-[13px]",
        size === "lg" && "size-12 text-[15px]",
        kind === "crypto" ? "border-2 border-blue text-blue" : "bg-ink text-ice",
      )}
    >
      {text}
    </span>
  );
}

export function MarketStatus({ stale, kind }: { stale: boolean; kind: "crypto" | "stock" }) {
  if (stale)
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-wash px-2 py-0.5 text-xs font-medium text-amber">
        <span aria-hidden className="size-1.5 rounded-full border border-current" />
        {kind === "stock" ? "Market closed" : "Price feed behind"}
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line px-2 py-0.5 text-xs text-ink-2">
      <span aria-hidden className="size-1.5 rounded-full bg-blue" />
      {kind === "stock" ? "Market open" : "Trades 24/7"}
    </span>
  );
}

export function ExternalLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className={cn("inline-flex items-center gap-1 underline decoration-line-strong underline-offset-3 hover:decoration-current", className)}
    >
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
