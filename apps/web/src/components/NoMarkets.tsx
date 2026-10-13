import { Unplug } from "lucide-react";
import type { NetworkStatus } from "../lib/skate";
import { chainName } from "../lib/wagmi";
import { NetworkStateCard, StateCard } from "./StateCard";

/** In place of a market widget: the wallet is on a network we don't support, or `product` isn't on this chain yet. */
export function NoMarkets({ status, chainId, product = "skate9" }: { status: NetworkStatus; chainId: number; product?: string }) {
  if (status.kind !== "ok") return <NetworkStateCard status={status} product={product} className="mt-8 sm:mt-14" />;
  return (
    <StateCard icon={Unplug} title={`${product} isn't on ${chainName(chainId)} yet`} body="Markets are coming soon." className="mt-8 sm:mt-14" />
  );
}
