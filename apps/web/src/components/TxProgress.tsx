import { ArrowUpRight, Check, X } from "lucide-react";
import { m } from "motion/react";
import { useId } from "react";
import { cn } from "../lib/cn";
import type { TxStep } from "../lib/tx";
import { explorerTxUrl } from "../lib/wagmi";
import { AssetMark, Spinner } from "./ui";

/** Token icon inside a progress ring: ink while working, green when done, red on failure. */
export function ProgressRing({ progress, symbol, tone, size = 84 }: { progress: number; symbol: string; tone?: "done" | "error"; size?: number }) {
  const glow = useId();
  const r = 40;
  const color = tone === "error" ? "var(--down)" : tone === "done" ? "var(--up)" : "var(--ink)";
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg viewBox="0 0 84 84" className="absolute inset-0 -rotate-90 overflow-visible" aria-hidden>
        {/* A filter with a generous region: CSS drop-shadow on SVG strokes can paint a faint box in some browsers. */}
        <defs>
          <filter id={glow} x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="2.5" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        <circle cx="42" cy="42" r={r} fill="none" stroke="var(--chip)" strokeWidth="3" />
        <m.circle
          cx="42"
          cy="42"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="3"
          strokeLinecap="round"
          filter={`url(#${glow})`}
          className="light:filter-none"
          initial={{ pathLength: 0 }}
          animate={{ pathLength: Math.max(progress, 0.04) }}
          transition={{ type: "spring", stiffness: 120, damping: 24 }}
        />
      </svg>
      <div className="absolute inset-[10px]">
        <AssetMark symbol={symbol} size={size - 20} />
      </div>
    </div>
  );
}

const SUB: Record<TxStep["status"], string | null> = {
  todo: null,
  wallet: "Confirm in wallet",
  pending: "Waiting for the network",
  done: null,
  error: null,
};

/** Approve → sign → send, one row per step. */
export function TxSteps({ steps, chainId, className }: { steps: TxStep[]; chainId: number; className?: string }) {
  return (
    <ol aria-label="Transaction progress" className={cn("border-t border-line", className)}>
      {steps.map((s, i) => {
        const url = s.hash ? explorerTxUrl(chainId, s.hash) : null;
        const active = s.status === "wallet" || s.status === "pending";
        return (
          <li key={s.id} className="flex items-center gap-3.5 border-b border-line px-1 py-[13px] last:border-b-0" aria-current={active ? "step" : undefined}>
            <span
              aria-hidden
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                s.status === "done" && "bg-ink text-void",
                active && "border-[1.5px] border-line-strong text-ink",
                s.status === "todo" && "border-[1.5px] border-line text-ink-3",
                s.status === "error" && "border-[1.5px] border-down/40 bg-down/12 text-down",
              )}
            >
              {s.status === "done" ? (
                <m.span initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}>
                  <Check width={15} height={15} strokeWidth={2.6} />
                </m.span>
              ) : active ? (
                <Spinner className="size-[15px]" />
              ) : s.status === "error" ? (
                <X width={15} height={15} strokeWidth={2.6} />
              ) : (
                i + 1
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className={cn("text-[15px] font-semibold", s.status === "done" ? "text-ink-2" : s.status === "error" ? "text-down" : s.status === "todo" ? "text-ink-2" : "text-ink")}>
                {s.label}
              </p>
              <p className={cn("mt-0.5 text-[13px]", s.status === "error" ? "text-down/80 light:text-down" : "text-ink-3")} aria-live="polite">
                {s.status === "error" ? s.error : s.status === "pending" && s.slow ? "Sent, waiting for confirmation" : (SUB[s.status] ?? s.hint)}
              </p>
            </div>
            {url && (
              <a href={url} target="_blank" rel="noreferrer noopener" aria-label={`${s.label} on explorer`} className="shrink-0 text-ink-3 hover:text-ink">
                <ArrowUpRight width={16} height={16} aria-hidden />
              </a>
            )}
          </li>
        );
      })}
    </ol>
  );
}
