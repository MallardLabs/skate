import { readMainnetOverview, robinhoodMainnet, robinhoodMainnetView } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { createPublicClient, http, type Address, type PublicClient } from "viem";

/** Reads only: the wallet never signs on mainnet, so this client sits outside wagmi. */
const client = createPublicClient({ chain: robinhoodMainnet, transport: http(), batch: { multicall: true } }) as PublicClient;

/** Markets, the vault and (with an address) the wallet's holdings on mainnet, refreshed every 30 s. */
export function useMainnet(user?: Address) {
  return useQuery({
    queryKey: ["mainnet", robinhoodMainnetView.chainId, user ?? null],
    queryFn: () => readMainnetOverview(client, robinhoodMainnetView, user),
    refetchInterval: 30_000,
    staleTime: 15_000,
  });
}
