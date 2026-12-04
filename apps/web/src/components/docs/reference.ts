import type { Address } from "viem";
import testnet from "../../../../../contracts/deployments/46630.json";

/* Reference data the docs show beside the SDK's deployment. Each piece mirrors a source of truth, which
   reference.test.ts checks: the deployment file, the worker's keeper config and its wrangler vars. */

export const MAINNET_EXPLORER = "https://robinhoodchain.blockscout.com";

/** Robinhood Chain mainnet Chainlink feeds the price keeper copies onto the testnet feeds (apps/worker/src/keeper/config.ts). */
export const MAINNET_FEEDS: Record<string, { name: string; address: Address }> = {
  cbBTC: { name: "CBBTC / USD", address: "0x0009cD492adf8167f9eEBf1293556A673530a21a" },
  NVDA: { name: "RHNVDA / USD", address: "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15" },
  MSTR: { name: "Robinhood MSTR / USD", address: "0x396118bdFB181e6240E74D243F266B061c0edc3D" },
  syrupUSDG: { name: "syrupUSDG / USDG Exchange Rate", address: "0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3" },
};
export const MAINNET_USDG_FEED: Address = "0x61B7e5650328764B076A108EFF5fa7282a1B9aD2";

/** Robinhood Chain mainnet vaults whose savings rate the keeper copies onto the testnet's vaults (worker MAINNET_VAULTS). */
export const MAINNET_VAULTS: Record<string, { name: string; address: Address }> = {
  spUSDG: { name: "Spark Savings USDG vault", address: "0xde770c84FE66E063336b31737cFE9790f18c4087" },
};

/** The worker's RATE_TARGETS (apps/worker/wrangler.jsonc), shown when the worker can't be reached. */
export const RATE_TARGETS: Record<string, number> = { cbBTC: 0.049, "NVDA-galaxy": 0.063, MSTR: 0.075, syrupUSDG: 0.042, spUSDG: 0.031, mGLO: 0.055, sUSDe: 0.043 };

/** Addresses the SDK deployment doesn't carry, read from the deployment file itself so they can't drift. */
export function testnetExtras(chainId: number): { oracleFactory: Address; keeper: Address } | undefined {
  if (chainId !== testnet.chainId) return undefined;
  return { oracleFactory: testnet.oracleFactory as Address, keeper: testnet.keeper as Address };
}

const MORPHO_RH = (id: string) => `https://app.morpho.org/robinhood-chain/market/${id}`;
export const SRC = {
  morphoBase: "https://app.morpho.org/base/market/0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
  aaveUsdc: "https://app.aave.com/reserve-overview/?underlyingAsset=0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48&marketName=proxy_aave_v3",
  morphoRhNvda: MORPHO_RH("0x8b16891f032a93b771347c9cb470a780e6699dd701553d3402aa3cdba6189c3e"),
  morphoRhSyrup: MORPHO_RH("0x919a9b6b94dae7c86620eaf7a08e597aae8a4c3a9e9c7671771fbaf62b6b61c7"),
  morphoRhSpUsdg: MORPHO_RH("0x0309c02dabf0be02682af1a2bde9a457f4df0f0b6bc889cde3f948e5315e4114"),
  morphoRhMglo: MORPHO_RH("0x93ed7865910b09f5a2e0dbfd4670c2d3bc1da9647f7c68e7975f37f497898cdb"),
  morphoRhUsde: MORPHO_RH("0xc845da65a020ddca5f132efa8fea79676d8edfdea504226a4c01e7a9e34cddd6"),
  kamino: "https://app.kamino.finance/",
  jupiter: "https://jup.ag/lend/borrow",
  spark: "https://app.spark.fi/",
  spUsdgVault: `${MAINNET_EXPLORER}/address/${MAINNET_VAULTS.spUSDG!.address}`,
  uniswapDeployments: "https://docs.uniswap.org/contracts/v4/deployments",
  morphoIrm: "https://docs.morpho.org/learn/concepts/irm/",
};
