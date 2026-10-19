import { readMainnetOverview, robinhoodMainnet, robinhoodMainnetView } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { createPublicClient, http, type Address, type PublicClient } from "viem";

/** Reads only: the wallet never signs on mainnet, so this client sits outside wagmi. */
const client = createPublicClient({ chain: robinhoodMainnet, transport: http(), batch: { multicall: true } }) as PublicClient;

export const mainnetExplorer = robinhoodMainnet.blockExplorers!.default.url;

/** The Thesis markets on Morpho's app. */
export const MORPHO_MARKET_URL: Record<string, string> = {
  "0xaa5c15428a5532e10f6ef598ff1bfcaffe41f3c3b37247399adb35a1cb5702e2":
    "https://app.morpho.org/robinhood-chain/variable/0xaa5c15428a5532e10f6ef598ff1bfcaffe41f3c3b37247399adb35a1cb5702e2/usdg-nvda",
  "0x139019e926388812624c4692cbc4e972cff408f41c07fc61c31f02ad8c4f0ed6":
    "https://app.morpho.org/robinhood-chain/variable/0x139019e926388812624c4692cbc4e972cff408f41c07fc61c31f02ad8c4f0ed6/usdg-mezo-btc-tst-lusd999-015d-261030",
};

/** Markets, the vault and (with an address) the wallet's holdings on mainnet, refreshed every 30 s. */
export function useMainnet(user?: Address) {
  return useQuery({
    queryKey: ["mainnet", robinhoodMainnetView.chainId, user ?? null],
    queryFn: () => readMainnetOverview(client, robinhoodMainnetView, user),
    refetchInterval: 30_000,
    staleTime: 15_000,
  });
}
