import { ConnectButton } from "@rainbow-me/rainbowkit";
import type { MarketSnapshot } from "@skate/sdk";
import { useSwitchChain } from "wagmi";
import { cn } from "../lib/cn";
import { ENABLE_ANVIL } from "../lib/env";
import { MARKET_META, type NetworkStatus } from "../lib/skate";
import { chainName, chains } from "../lib/wagmi";
import { useKeeperStatus } from "../lib/funding";
import { ClockIcon, WalletIcon } from "./icons";
import { Button, Notice, Panel } from "./ui";

/** Shown wherever Skate can't read markets on the current chain. */
export function NetworkGate({ status, className }: { status: NetworkStatus; className?: string }) {
  const { switchChain, isPending } = useSwitchChain();
  if (status.kind === "ok") return null;
  const target = chains.find((c) => c.id !== status.chainId && (ENABLE_ANVIL ? c.id === 31337 : true));
  return (
    <Panel className={cn("p-6 sm:p-8", className)}>
      <h2 className="text-lg font-semibold wide text-balance">
        {status.kind === "unsupported"
          ? "Your wallet is on a network Skate doesn't support"
          : `Skate isn't deployed on ${chainName(status.chainId)} yet`}
      </h2>
      <p className="mt-2 max-w-[60ch] text-sm text-ink-2 text-pretty">
        {status.kind === "unsupported"
          ? "Switch to a supported network to see markets and manage positions."
          : "The testnet deployment is on its way. Until then, markets and positions can't be read here. The cost calculator still works with live perp funding."}
      </p>
      {target && (
        <Button className="mt-5" variant="secondary" loading={isPending} onClick={() => switchChain({ chainId: target.id as never })}>
          Switch to {target.name}
        </Button>
      )}
    </Panel>
  );
}

/** Empty state for wallet-only screens. */
export function ConnectPrompt({ title, body }: { title: string; body: string }) {
  return (
    <Panel className="flex flex-col items-start gap-4 p-6 sm:p-8">
      <span className="flex size-11 items-center justify-center rounded-full bg-blue-wash text-blue">
        <WalletIcon />
      </span>
      <div>
        <h2 className="text-lg font-semibold wide text-balance">{title}</h2>
        <p className="mt-1.5 max-w-[56ch] text-sm text-ink-2 text-pretty">{body}</p>
      </div>
      <ConnectButton.Custom>
        {({ openConnectModal, mounted }) => (
          <Button onClick={openConnectModal} disabled={!mounted}>
            Connect wallet
          </Button>
        )}
      </ConnectButton.Custom>
    </Panel>
  );
}

const ago = (unix: number) => {
  const s = Math.max(0, Date.now() / 1000 - unix);
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400 * 2) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} days ago`;
};

/** Shown while the collateral price is frozen: tokenized stocks outside US market hours, or a lagging feed. */
export function StaleBanner({ snap, mode, className }: { snap: MarketSnapshot; mode: "open" | "manage"; className?: string }) {
  const keeper = useKeeperStatus();
  if (!snap.priceStale) return null;
  const sym = snap.market.symbol;
  const stock = MARKET_META[sym]?.kind === "stock";
  const usOpen = keeper.data?.[sym.toUpperCase()];
  const surcharge = (snap.staleSwapFeeBps / 100).toFixed(2);
  const advice = mode === "open" ? "Opening now is allowed but not recommended." : "Reducing or closing is always available.";
  return (
    <Notice
      tone="warn"
      className={className}
      title={stock ? `${sym} is trading on a frozen price until the US market reopens` : `The ${sym} price feed is behind`}
    >
      <p className="flex items-start gap-1.5">
        <ClockIcon width={15} height={15} className="mt-0.5 shrink-0" />
        <span>
          {stock
            ? `Tokenized-stock oracles stop updating outside US market hours (last update ${ago(snap.priceUpdatedAt)}). Swaps carry an extra ${surcharge}% fee while the price is frozen, and the price can gap when trading resumes, which can move you closer to liquidation in one step. `
            : `The oracle last updated ${ago(snap.priceUpdatedAt)}. Until it catches up, swaps carry an extra ${surcharge}% fee and the on-chain price may differ from the market. `}
          {advice}
          {stock && usOpen === true && " Robinhood's 24/5 schedule shows trading is open, so the price should resume with the next feed update."}
          {stock && usOpen === false && " Robinhood's 24/5 schedule shows the US market is closed right now."}
        </span>
      </p>
    </Notice>
  );
}
