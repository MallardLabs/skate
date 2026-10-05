import { cn } from "../lib/cn";
import { shortHash } from "../lib/format";
import type { TxStep } from "../lib/tx";
import { explorerTxUrl } from "../lib/wagmi";
import { CheckIcon, Spinner } from "./icons";
import { ExternalLink } from "./ui";

const statusText: Record<TxStep["status"], string> = {
  todo: "Waiting",
  wallet: "Confirm in your wallet",
  pending: "Waiting for the network",
  done: "Done",
  error: "Failed",
};

/** A real sequence (approve → sign → send), so numbered steps are earned here. */
export function TxStepper({ steps, chainId, className }: { steps: TxStep[]; chainId: number; className?: string }) {
  return (
    <ol className={cn("space-y-0", className)} aria-label="Transaction progress">
      {steps.map((s, i) => {
        const url = s.hash ? explorerTxUrl(chainId, s.hash) : null;
        const last = i === steps.length - 1;
        return (
          <li key={s.id} className="relative flex gap-3 pb-4 last:pb-0" aria-current={s.status === "wallet" || s.status === "pending" ? "step" : undefined}>
            {!last && (
              <span
                aria-hidden
                className={cn("absolute top-8 bottom-1 left-[13px] w-0.5 rounded", s.status === "done" ? "bg-blue" : "bg-line")}
              />
            )}
            <span
              aria-hidden
              className={cn(
                "num relative flex size-7 shrink-0 items-center justify-center rounded-full border-2 text-xs font-semibold",
                s.status === "todo" && "border-line text-ink-3",
                (s.status === "wallet" || s.status === "pending") && "border-blue text-blue",
                s.status === "done" && "border-blue bg-blue text-on-blue",
                s.status === "error" && "border-red bg-red-wash text-red",
              )}
            >
              {s.status === "done" ? (
                <CheckIcon width={14} height={14} strokeWidth={2.6} />
              ) : s.status === "wallet" || s.status === "pending" ? (
                <Spinner />
              ) : s.status === "error" ? (
                "!"
              ) : (
                i + 1
              )}
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <p className={cn("text-sm font-semibold", s.status === "todo" ? "text-ink-2" : "text-ink")}>{s.label}</p>
                <p
                  className={cn(
                    "text-xs",
                    s.status === "error" ? "font-medium text-red" : s.status === "done" ? "text-blue" : "text-ink-3",
                  )}
                  aria-live="polite"
                >
                  {statusText[s.status]}
                </p>
              </div>
              {s.status === "error" && s.error ? (
                <p className="mt-1 text-sm text-pretty text-red" role="alert">
                  {s.error}
                </p>
              ) : (
                <p className="mt-0.5 text-xs text-ink-3 text-pretty">{s.hint}</p>
              )}
              {s.hash && (
                <p className="mt-1 text-xs text-ink-2">
                  {url ? (
                    <ExternalLink href={url}>
                      <span className="num">{shortHash(s.hash)}</span> on explorer
                    </ExternalLink>
                  ) : (
                    <span className="num" title={s.hash}>
                      Tx {shortHash(s.hash)}
                    </span>
                  )}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
