import { readMainnetOverview, robinhoodMainnet, robinhoodMainnetView } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { createPublicClient, type Address, type PublicClient } from "viem";
import { rpcTransport } from "./network";

/** Reads only: the wallet never signs on mainnet, so this client sits outside wagmi. Uses this browser's RPC if set. */
export const mainnetClient = createPublicClient({
  chain: robinhoodMainnet,
  transport: rpcTransport(robinhoodMainnet),
  batch: { multicall: true },
}) as PublicClient;

/** Markets, the vault and (with an address) the wallet's holdings on mainnet, refreshed every 30 s. */
export function useMainnet(user?: Address) {
  return useQuery({
    queryKey: ["mainnet", robinhoodMainnetView.chainId, user ?? null],
    queryFn: () => readMainnetOverview(mainnetClient, robinhoodMainnetView, user),
    refetchInterval: 30_000,
    staleTime: 15_000,
  });
}
