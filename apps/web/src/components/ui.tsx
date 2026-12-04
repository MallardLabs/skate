import { ChevronDown, Info, Loader2 } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentType,
  type ReactNode,
  type Ref,
  type SVGProps,
} from "react";
import { useAccount, useSwitchChain } from "wagmi";
import { cn } from "../lib/cn";
import { openConnect } from "../lib/connect";

/* ---------- Surfaces ---------- */

export function Card({
  className,
  children,
  as: As = "section",
  ...rest
}: { className?: string; children: ReactNode; as?: "section" | "div" | "article" | "aside" } & Record<string, unknown>) {
  return (
    <As className={cn("rounded-card border border-line bg-panel shadow-card", className)} {...rest}>
      {children}
    </As>
  );
}

/* ---------- Buttons ---------- */

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg";

export const buttonClass = (variant: Variant = "primary", size: Size = "md", className?: string) =>
  cn(
    "inline-flex items-center justify-center gap-2 rounded-full font-semibold whitespace-nowrap select-none",
    "transition-[background-color,color,opacity,transform] duration-150 ease-out active:scale-[0.98] disabled:active:scale-100",
    size === "sm" && "h-8 px-3.5 text-[13px]",
    size === "md" && "h-11 px-5 text-sm",
    size === "lg" && "h-14 px-6 text-base",
    variant === "primary" && "bg-ink text-void hover:bg-ink/90 disabled:bg-chip disabled:text-ink-3",
    variant === "secondary" && "border border-line bg-raised text-ink hover:bg-chip disabled:text-ink-3",
    variant === "ghost" && "text-ink-2 hover:bg-raised hover:text-ink",
    variant === "danger" && "border border-down/40 bg-down/12 text-down hover:bg-down/18 disabled:opacity-50",
    className,
  );

export function Spinner({ className }: { className?: string }) {
  return <Loader2 aria-hidden className={cn("size-4 animate-spin", className)} />;
}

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

export function IconButton({
  icon: Icon,
  label,
  className,
  active,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: ComponentType<SVGProps<SVGSVGElement>>; label: string; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      {...rest}
      className={cn(
        "flex size-10 shrink-0 items-center justify-center rounded-full text-ink transition-colors hover:bg-raised active:scale-95",
        active && "bg-chip",
        className,
      )}
    >
      <Icon width={19} height={19} aria-hidden />
    </button>
  );
}

/**
 * The one primary button for a transaction: connect → switch network → disabled reason → action.
 * The label crossfades as the state changes.
 */
export function ActionButton({
  chainId,
  label,
  disabledReason,
  running,
  onClick,
  variant = "primary",
  className,
}: {
  chainId: number;
  label: string;
  disabledReason?: string | null;
  running?: boolean;
  onClick: () => void;
  variant?: "primary" | "danger";
  className?: string;
}) {
  const { isConnected, chainId: walletChain } = useAccount();
  const { switchChain, isPending } = useSwitchChain();
  const cls = buttonClass(variant, "lg", cn("w-full", className));
  const text = (t: string) => (
    <AnimatePresence mode="popLayout" initial={false}>
      <m.span key={t} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.16 }}>
        {t}
      </m.span>
    </AnimatePresence>
  );
  if (!isConnected)
    return (
      <button type="button" className={buttonClass("primary", "lg", cn("w-full", className))} onClick={openConnect}>
        {text("Connect wallet")}
      </button>
    );
  if (walletChain !== chainId)
    return (
      <button type="button" className={buttonClass("primary", "lg", cn("w-full", className))} onClick={() => switchChain({ chainId: chainId as never })}>
        {isPending && <Spinner />}
        {text("Switch network")}
      </button>
    );
  return (
    <button type="button" className={cls} disabled={!!disabledReason || running} onClick={onClick}>
      {running && <Spinner />}
      {text(running ? "Confirm in wallet" : (disabledReason ?? label))}
    </button>
  );
}

/* ---------- Notices ---------- */

/** One line by default. `body` makes it expandable; danger is for things that block you. */
export function Notice({
  tone = "neutral",
  icon: Icon,
  lead,
  body,
  trail,
  defaultOpen = false,
  className,
}: {
  tone?: "neutral" | "danger";
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  lead: ReactNode;
  body?: ReactNode;
  trail?: ReactNode;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const danger = tone === "danger";
  const head = (
    <>
      <Icon width={16} height={16} aria-hidden className={cn("mt-px shrink-0", danger ? "text-down" : "text-ink-2")} />
      <span className={cn("min-w-0 flex-1 text-left text-[13px] leading-snug font-semibold", danger ? "text-down" : "text-ink")}>{lead}</span>
    </>
  );
  return (
    <m.div
      layout="position"
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      role={danger ? "alert" : "status"}
      // One quiet row for every notice: colour only on the icon and the lead, never a tinted box (App v2).
      className={cn("rounded-[14px] bg-raised px-3.5 py-[11px]", danger && "nudge", className)}
    >
      <div className="flex items-start gap-2.5">
        {body ? (
          <button type="button" className="flex min-w-0 flex-1 items-start gap-2.5" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            {head}
            <ChevronDown width={16} height={16} aria-hidden className={cn("mt-px shrink-0 text-ink-2 transition-transform duration-200", open && "rotate-180")} />
          </button>
        ) : (
          head
        )}
        {trail && <div className="shrink-0">{trail}</div>}
      </div>
      <AnimatePresence initial={false}>
        {body && open && (
          <m.div
            id={id}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <p className="pt-1.5 pl-[26px] text-[13px] leading-relaxed text-ink-2">{body}</p>
          </m.div>
        )}
      </AnimatePresence>
    </m.div>
  );
}

/* ---------- Controls ---------- */

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative h-[22px] w-[38px] shrink-0 rounded-full transition-colors duration-200 disabled:opacity-45",
        checked ? "bg-ink" : "bg-chip",
      )}
    >
      <m.span
        layout
        className={cn("absolute top-[2px] size-[18px] rounded-full", checked ? "right-[2px] bg-void" : "left-[2px] bg-ink-2")}
      />
    </button>
  );
}

/**
 * Pill segmented control. Radio semantics (arrow keys for free); the active pill glides between options.
 * `tone="solid"` is the nav look (white pill, black text); `tone="soft"` a raised chip.
 */
export function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange,
  className,
  size = "md",
  tone = "solid",
  stretch,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
  className?: string;
  size?: "sm" | "md";
  tone?: "solid" | "soft";
  stretch?: boolean;
}) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn(
        "inline-flex gap-0.5 rounded-full p-1",
        tone === "solid" ? "border border-line bg-glass" : "bg-raised",
        stretch && "flex w-full",
        className,
      )}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <label
            key={String(o.value)}
            className={cn(
              "relative flex items-center justify-center rounded-full text-center font-semibold whitespace-nowrap select-none",
              size === "md" ? "h-8 px-4 text-[13px]" : "h-7 px-3 text-xs",
              stretch && "flex-1",
              "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ink",
              o.disabled ? "cursor-not-allowed text-ink/20 line-through" : active ? "" : "text-ink-2 hover:text-ink",
            )}
          >
            {active && (
              <m.span
                layoutId={`seg-${name}`}
                className={cn("absolute inset-0 rounded-full", tone === "solid" ? "bg-ink" : "border border-line-strong bg-chip")}
                transition={{ type: "spring", stiffness: 500, damping: 40 }}
              />
            )}
            <input
              type="radio"
              name={name}
              className="sr-only"
              checked={active}
              disabled={o.disabled}
              onChange={() => onChange(o.value)}
            />
            <span className={cn("relative", active && (tone === "solid" ? "text-void" : "text-ink"))}>{o.label}</span>
          </label>
        );
      })}
    </div>
  );
}

/** Anchored popover: click outside or Escape closes it. */
export function Popover({
  open,
  onClose,
  children,
  className,
  align = "end",
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  align?: "start" | "end";
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const anchor = ref.current?.parentElement;
      if (anchor && !anchor.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);
  return (
    <AnimatePresence>
      {open && (
        <m.div
          ref={ref}
          initial={{ opacity: 0, y: -6, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -4, scale: 0.98 }}
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          style={{ transformOrigin: align === "end" ? "top right" : "top left" }}
          className={cn(
            "absolute top-[calc(100%+8px)] z-popover rounded-[20px] border border-line-strong bg-panel p-1.5 shadow-pop",
            align === "end" ? "right-0" : "left-0",
            className,
          )}
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>
  );
}

/** Row inside a menu popover. */
export function MenuItem({
  icon: Icon,
  children,
  trail,
  tone,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: ComponentType<SVGProps<SVGSVGElement>>; trail?: ReactNode; tone?: "danger" }) {
  return (
    <button
      type="button"
      {...rest}
      className={cn(
        "flex w-full items-center gap-3 rounded-[14px] px-3 py-2.5 text-left text-sm font-medium transition-colors hover:bg-raised",
        tone === "danger" ? "text-down" : "text-ink",
        rest.className,
      )}
    >
      <Icon width={17} height={17} aria-hidden className={tone === "danger" ? "text-down" : "text-ink-2"} />
      <span className="min-w-0 flex-1">{children}</span>
      {trail}
    </button>
  );
}

/* ---------- Data ---------- */

/** Rolls to new values instead of jumping. Respects reduced motion. */
export function AnimatedNumber({
  value,
  format,
  className,
  from: initial,
  delay = 0,
  duration = 420,
  clock,
  ref,
}: {
  value: number | null;
  format: (n: number) => string;
  className?: string;
  /** Roll in from this value on mount, instead of showing `value` straight away. */
  from?: number;
  /** ms to wait before a roll starts. */
  delay?: number;
  /** ms a roll takes. */
  duration?: number;
  /** Time source (ms) for `delay` and `duration`; defaults to the frame clock. The intro passes its own, so fast-forward speeds the roll up too. */
  clock?: () => number;
  ref?: Ref<HTMLSpanElement>;
}) {
  const [shown, setShown] = useState(initial ?? value);
  const from = useRef(initial ?? value);
  useEffect(() => {
    if (value === null || from.current === null || !Number.isFinite(value) || !Number.isFinite(from.current)) {
      from.current = value;
      setShown(value);
      return;
    }
    const start = from.current;
    if (start === value || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      from.current = value;
      setShown(value);
      return;
    }
    let raf = 0;
    const t0 = clock ? clock() : performance.now();
    const wait = Math.max(delay, 0);
    const tick = (t: number) => {
      const k = Math.min(Math.max(((clock ? clock() : t) - t0 - wait) / duration, 0), 1);
      if (k > 0) {
        const eased = 1 - (1 - k) ** 4;
        const v = start + (value - start) * eased;
        from.current = v;
        setShown(v);
      }
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]); // each roll keeps the timing it started with
  return (
    <span ref={ref} className={cn("num", className)}>
      {shown === null ? "—" : format(shown)}
    </span>
  );
}

/** Label over value. `from` shows a before → after change. */
/** A small info icon that shows `children` on hover, or on focus (a tap on phones). */
export function InfoTip({ label, children, align = "center" }: { label: string; children: ReactNode; align?: "start" | "center" | "end" }) {
  const id = useId();
  return (
    <span className="group/tip relative inline-flex">
      <button
        type="button"
        aria-label={label}
        aria-describedby={id}
        className="rounded-full text-ink-3 outline-none hover:text-ink-2 focus-visible:text-ink-2 focus-visible:outline-2 focus-visible:outline-ink"
      >
        <Info width={13} height={13} aria-hidden />
      </button>
      <span
        role="tooltip"
        id={id}
        className={cn(
          "pointer-events-none absolute bottom-full z-20 mb-1.5 w-max max-w-[260px] rounded-[10px] border border-line-strong bg-chip px-2.5 py-1.5 text-xs font-medium text-ink opacity-0 shadow-pop transition-opacity duration-150 group-focus-within/tip:opacity-100 group-hover/tip:opacity-100",
          align === "start" ? "left-0" : align === "end" ? "right-0" : "left-1/2 -translate-x-1/2",
        )}
      >
        {children}
      </span>
    </span>
  );
}

/** "Fees" with an info icon listing the fees it adds up. */
export function FeesLabel({ parts }: { parts: [string, ReactNode][] }) {
  return (
    <span className="inline-flex items-center gap-1">
      Fees
      <InfoTip label="What the fees are" align="start">
        <span className="flex flex-col gap-0.5">
          {parts.map(([k, v]) => (
            <span key={k} className="flex justify-between gap-4">
              <span className="text-ink-2">{k}</span>
              <span className="num">{v}</span>
            </span>
          ))}
        </span>
      </InfoTip>
    </span>
  );
}

export function Stat({
  label,
  value,
  sub,
  from,
  tone,
  className,
  children,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  from?: ReactNode;
  tone?: "up" | "down";
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-xs font-medium text-ink-3">{label}</dt>
      <dd className="mt-1 flex min-w-0 items-baseline gap-1.5">
        {from !== undefined && (
          <>
            <span className="num truncate text-sm font-medium text-ink-3">{from}</span>
            <span aria-hidden className="text-[13px] text-ink-3">
              →
            </span>
            <span className="sr-only"> to </span>
          </>
        )}
        <span className={cn("num truncate text-[15px] font-semibold", tone === "up" && "text-up", tone === "down" && "text-down")}>{value}</span>
        {sub && <span className="num truncate text-xs font-medium text-ink-3">{sub}</span>}
      </dd>
      {children}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={cn("block animate-pulse rounded-md bg-raised", className)} />;
}

/** Brand icons in public/tokens/. */
const TOKEN_ICONS: Record<string, string> = {
  NVDA: "/tokens/NVDA.png",
  MSTR: "/tokens/MSTR.png",
  cbBTC: "/tokens/cbBTC.webp",
  USDG: "/tokens/USDG.png",
  USDC: "/tokens/USDC.png",
  TSLA: "/tokens/TSLA.png",
  AAPL: "/tokens/AAPL.png",
  AMZN: "/tokens/AMZN.png",
  META: "/tokens/META.png",
  COIN: "/tokens/COIN.png",
  HOOD: "/tokens/HOOD.png",
  MSFT: "/tokens/MSFT.png",
  SPCX: "/tokens/SPCX.png",
  WETH: "/tokens/WETH.png",
  spUSDG: "/tokens/spUSDG.svg",
  syrupUSDG: "/tokens/syrupUSDG.png",
  mGLO: "/tokens/mGLO.png",
  sUSDe: "/tokens/sUSDe.png",
  deSPXA: "/tokens/deSPXA.png",
};

/**
 * A Base stock token ("NVDAc", Coinbase's) shows its share's icon. Others with no icon get a monogram: the dollar for a
 * loan token, else the first letter.
 */
const iconFor = (symbol: string): string | undefined =>
  TOKEN_ICONS[symbol] ?? (/^[A-Z]+c$/.test(symbol) ? TOKEN_ICONS[symbol.slice(0, -1)] : undefined);
const MONOGRAMS: Record<string, string> = { USDG: "$", USDC: "$" };

/** The icon URL for a token, or null when it only has a monogram. */
export const tokenIconUrl = (symbol: string): string | null => iconFor(symbol) ?? null;

/** Icons with a corner badge (Spark's mark on spUSDG), drawn whole: a round crop would cut the badge off. */
const BADGED_ICONS = new Set(["spUSDG"]);
export const tokenIconBadged = (symbol: string) => BADGED_ICONS.has(symbol);

/** Token icon, or a monogram puck for assets without one. */
export function AssetMark({ symbol, size = 36, className }: { symbol: string; size?: number; className?: string }) {
  const icon = iconFor(symbol);
  const style = { width: size, height: size };
  if (icon)
    return (
      <img
        src={icon}
        alt=""
        aria-hidden
        draggable={false}
        loading="lazy"
        decoding="async"
        style={style}
        className={cn(tokenIconBadged(symbol) ? "shrink-0 object-contain" : "shrink-0 rounded-full bg-white object-cover", className)}
      />
    );
  const text = MONOGRAMS[symbol] ?? symbol.replace(/^(cb|w|W)/, "").slice(0, 1).toUpperCase();
  return (
    <span
      aria-hidden
      style={{ ...style, fontSize: Math.round(size * (text.length > 1 ? 0.3 : 0.4)) }}
      className={cn("inline-flex shrink-0 items-center justify-center rounded-full bg-chip font-bold text-ink", className)}
    >
      {text}
    </span>
  );
}

export function ExternalLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={cn("inline-flex items-center gap-1 hover:text-ink", className)}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/**
 * Centered dialog (a bottom sheet on phones) with a dimmed backdrop. Focus moves in on open, Tab stays inside, and
 * focus returns to whatever opened it. Escape and backdrop clicks close it.
 */
export function Dialog({
  open,
  onClose,
  label,
  children,
  className,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const focusables = () =>
      [...(panel.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [])];
    requestAnimationFrame(() => (focusables()[0] ?? panel.current)?.focus());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return onClose();
      if (e.key !== "Tab") return;
      const f = focusables();
      if (!f.length) return;
      const first = f[0]!;
      const last = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus?.();
    };
  }, [open, onClose]);
  return (
    <AnimatePresence>
      {open && (
        <m.div
          className="fixed inset-0 z-dialog flex items-end justify-center bg-scrim p-3 backdrop-blur-sm sm:items-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
        >
          <m.div
            ref={panel}
            role="dialog"
            aria-modal="true"
            aria-label={label}
            tabIndex={-1}
            initial={{ opacity: 0, y: 24, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 420, damping: 36 }}
            onClick={(e) => e.stopPropagation()}
            className={cn("w-full max-w-[440px] rounded-card border border-line-strong bg-panel p-5 shadow-dialog outline-none", className)}
          >
            {children}
          </m.div>
        </m.div>
      )}
    </AnimatePresence>
  );
}
