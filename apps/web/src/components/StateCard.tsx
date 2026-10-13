import { deployments } from "@skate/sdk";
import { Unplug, type LucideIcon } from "lucide-react";
import { m } from "motion/react";
import type { ReactNode } from "react";
import { useSwitchChain } from "wagmi";
import { cn } from "../lib/cn";
import type { NetworkStatus } from "../lib/skate";
import { chainName, chains } from "../lib/wagmi";
import { buttonClass, Spinner } from "./ui";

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
