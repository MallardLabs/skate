import { deployments } from "@skate/sdk";
import { Unplug, type LucideIcon } from "lucide-react";
import { m } from "motion/react";
import type { ReactNode } from "react";
import { useSwitchChain } from "wagmi";
import { cn } from "../lib/cn";
import type { NetworkStatus } from "../lib/skate";
import { chainName, chains } from "../lib/wagmi";
import { AssetMark, buttonClass, Spinner } from "./ui";

/** A state card's button: `primary` for the way forward, `secondary` for a retry or a reset. */
export const stateAction = (variant: "primary" | "secondary" = "primary") => buttonClass(variant, "md", "h-[42px] px-[22px]");

/**
 * The one card for empty and gated states on Trade, Earn, Portfolio and Activity: an icon, a title, one short line and
 * an optional action, in one width.
 */
export function StateCard({
  icon: Icon,
  title,
  body,
  action,
  className,
}: {
  icon: LucideIcon;
  title: string;
  body?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <m.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
      className={cn(
        "mx-auto flex w-full max-w-[400px] flex-col items-center rounded-card border border-line bg-panel px-6 py-8 text-center shadow-card",
        className,
      )}
    >
      <span aria-hidden className="flex size-[52px] items-center justify-center rounded-2xl bg-chip text-ink">
        <Icon width={24} height={24} />
      </span>
      <h2 className="mt-4 text-base font-semibold text-balance">{title}</h2>
      {body && <p className="mt-1.5 max-w-[34ch] text-sm text-ink-2 text-pretty">{body}</p>}
      {action && <div className="mt-5">{action}</div>}
    </m.div>
  );
}

/** Wrong network, or a chain `product` isn't on: "Switch to Robinhood Chain Testnet." with the button, everywhere. */
export function NetworkStateCard({
  status,
  product = "skate9",
  className,
}: {
  status: Exclude<NetworkStatus, { kind: "ok" }>;
  product?: string;
  className?: string;
}) {
  const { switchChain, isPending } = useSwitchChain();
  const target = chains.find((c) => c.id !== status.chainId && deployments[c.id]) ?? chains.find((c) => deployments[c.id]);
  return (
    <StateCard
      icon={Unplug}
      title={status.kind === "unsupported" ? "Wrong network" : `${product} isn't on ${chainName(status.chainId)} yet`}
      body={target ? `Switch to ${chainName(target.id)}.` : undefined}
      action={
        target && (
          <button type="button" className={stateAction()} onClick={() => switchChain({ chainId: target.id as never })} disabled={isPending}>
            {isPending && <Spinner />}
            Switch network
          </button>
        )
      }
      className={className}
    />
  );
}

/**
 * A gated or empty page over a faded outline of what it will hold (App v2): the shape of the table or list behind,
 * blurred, with the message and its action on top. The outline is decoration (tokens and bars, no numbers).
 */
export function GhostState({
  kind,
  title,
  body,
  action,
  className,
}: {
  kind: "positions" | "activity";
  title: string;
  body?: string;
  action?: ReactNode;
  className?: string;
}) {
  const marks = ["NVDA", "cbBTC", "MSTR"];
  return (
    <m.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
      className={cn("relative", className)}
    >
      <div aria-hidden className="pointer-events-none opacity-60 blur-[1.5px] select-none">
        <div className="rounded-[24px] border border-line bg-panel px-5 py-1 shadow-card">
          {(kind === "positions" ? marks : [...marks, "NVDA"]).map((sym, i) => (
            <div key={i} className="flex items-center gap-3 border-b border-line py-4 last:border-b-0">
              <AssetMark symbol={sym} size={36} />
              <div className="flex-1">
                <div className="h-3.5 w-24 rounded-full bg-chip" />
                <div className="mt-2 h-3 w-16 rounded-full bg-raised" />
              </div>
              {kind === "positions" && <div className="hidden h-3.5 w-20 rounded-full bg-chip sm:block" />}
              <div className="h-3.5 w-16 rounded-full bg-chip" />
            </div>
          ))}
        </div>
      </div>
      <div aria-hidden className="absolute inset-0 [background:radial-gradient(60%_60%_at_50%_45%,var(--void)_30%,transparent_100%)] opacity-90" />
      <div className="absolute inset-x-0 top-1/2 flex -translate-y-1/2 flex-col items-center px-4 text-center">
        <h2 className="text-[22px] font-semibold tracking-[-0.02em] text-balance sm:text-2xl">{title}</h2>
        {body && <p className="mt-2 max-w-[38ch] text-[15px] font-medium text-ink-2 text-pretty">{body}</p>}
        {action && <div className="mt-6 flex flex-wrap justify-center gap-2.5">{action}</div>}
      </div>
    </m.div>
  );
}
