import { readActivity, type ActivityItem } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { skateKeys, useNetwork, useSkateClient } from "./skate";

/** The connected user's Morpho history on the read chain, newest first. Lives under skateKeys.all, so it refreshes after every Skate transaction. */
export function useActivity() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  return useQuery<ActivityItem[]>({
    queryKey: [...skateKeys.all(chainId), "activity", address],
    enabled: !!deployment && !!client && !!address,
    refetchInterval: 30_000,
    queryFn: () => readActivity(client!, deployment!, address as Address),
  });
}
