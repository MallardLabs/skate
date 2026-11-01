/** Prints each Skate market's live state on Robinhood Chain Testnet. `pnpm --filter @skate/sdk rates` */
import { createPublicClient, http, type PublicClient } from "viem";
import { getDeployment, readMarketSnapshot, requirePrice, robinhoodTestnet } from "../src";

const client = createPublicClient({ chain: robinhoodTestnet, transport: http() }) as PublicClient;
const d = getDeployment(robinhoodTestnet.id);
for (const m of d.markets) {
  const s = requirePrice(await readMarketSnapshot(client, d, m));
  console.log(
    `${m.symbol.padEnd(6)} $${s.priceUsd.toFixed(2).padStart(10)}  util ${(s.utilization * 100).toFixed(1)}%  ` +
      `borrow ${(s.borrowApy * 100).toFixed(2)}%  supply ${(s.supplyApy * 100).toFixed(2)}%  ` +
      `available ${(Number(s.liquidity) / 1e6).toLocaleString()} USDG  stale=${s.priceStale}`,
  );
}
