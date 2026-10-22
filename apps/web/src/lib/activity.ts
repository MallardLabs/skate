import { readActivity, type ActivityItem } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { skateKeys, useHolder, useNetwork, useSkateClient } from "./skate";

/**
 * The connected user's Morpho history on the read chain, newest first: the wallet's own, its skate9 account's (once
 * deployed) and its accounts' on earlier versions (a moved position keeps its history, and an old account's own
 * position gets one). Several holders can hold one market: take each position's actions with positionLeg. Lives
 * under skateKeys.all, so it refreshes after every Skate transaction.
 */
export function useActivity() {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const holder = useHolder();
  const account = holder.data?.kind === "account" && holder.data.deployed ? holder.data.address : undefined;
  return useQuery<ActivityItem[]>({
    queryKey: [...skateKeys.all(chainId), "activity", address, account],
    enabled: !!deployment && !!client && !!address && !!holder.data,
    refetchInterval: 30_000,
    queryFn: () => readActivity(client!, deployment!, address as Address, { account, earlierAccounts: true }),
  });
}
