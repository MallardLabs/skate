/**
 * Prints the read-only mainnet view: the Thesis vault, its markets, and one address's holdings (the argument, or the
 * vault's owner). Reads only. `pnpm --filter @skate/sdk mainnet-view [address]`
 */
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { readMainnetOverview, robinhoodMainnet, robinhoodMainnetView as view, toHuman, vaultV2Abi } from "../src";

const client = createPublicClient({ chain: robinhoodMainnet, transport: http() }) as PublicClient;
const user =
  (process.argv[2] as Address | undefined) ??
  (await client.readContract({ address: view.vault.address, abi: vaultV2Abi, functionName: "owner" }));

const usdg = (x: bigint) => `${toHuman(x, 6).toLocaleString(undefined, { maximumFractionDigits: 6 })} USDG`;
const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

const { markets, vault, wallet } = await readMainnetOverview(client, view, user);

console.log("Markets");
for (const s of markets) {
  console.log(
    `  ${s.market.symbol.padEnd(21)} price ${s.price.toFixed(4).padStart(10)}  LLTV ${pct(s.lltv)}  ` +
      `max ${s.maxLeverage.toFixed(2)}x${s.market.leverageable ? "" : " (no loops)"}  supply ${usdg(s.state.totalSupplyAssets)}  ` +
      `borrow ${usdg(s.state.totalBorrowAssets)}  liquidity ${usdg(s.liquidity)}  util ${pct(s.utilization)}  ` +
      `borrow APY ${pct(s.borrowApy)}  supply APY ${pct(s.supplyApy)}`,
  );
  console.log(`    ${s.market.collateral.symbol} ${s.market.id}`);
}

console.log(`\nVault ${vault.name} (${vault.symbol}) ${vault.address}`);
console.log(
  `  total ${usdg(vault.totalAssets)}  shares ${toHuman(vault.totalSupply, vault.decimals)}  share price ${vault.sharePrice}  ` +
    `idle ${usdg(vault.idle)}  other ${usdg(vault.otherAssets)}  adapter cap ${usdg(vault.adapterCap)}`,
);
console.log(
  `  fees: performance ${pct(vault.performanceFee)}, management ${pct(vault.managementFee)}/yr  ` +
    `APY ${pct(vault.apy)} (gross ${pct(vault.grossApy)})`,
);
for (const a of vault.allocations) {
  console.log(
    `  ${a.market.market.symbol.padEnd(21)} allocation ${usdg(a.allocation)}  supplied ${usdg(a.supplied)}  ` +
      `weight ${pct(a.weight)}  cap ${usdg(a.absoluteCap)} / ${pct(a.relativeCap)}`,
  );
}
if (vault.unlistedMarkets.length) console.log(`  unlisted markets: ${vault.unlistedMarkets.join(", ")}`);

if (wallet) {
  console.log(`\nWallet ${wallet.user}`);
  console.log(`  ${usdg(wallet.usdgBalance)}  vault ${toHuman(wallet.vaultShares, vault.decimals)} shares = ${usdg(wallet.vaultAssets)}`);
  for (const p of wallet.positions) {
    console.log(
      `  ${p.market.symbol.padEnd(21)} supplied ${usdg(p.supplied)}  collateral ${toHuman(p.collateral, p.market.collateral.decimals)}  ` +
        `debt ${usdg(p.debt)}  health ${p.metrics.healthFactor}`,
    );
  }
}
