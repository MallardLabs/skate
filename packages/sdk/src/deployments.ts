import { defineChain, type Address, type Hex } from "viem";
import { rawDeployments } from "./deployments.generated";

export const robinhoodTestnet = defineChain({
  id: 46630,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.chain.robinhood.com"] } },
  blockExplorers: {
    default: { name: "Blockscout", url: "https://explorer.testnet.chain.robinhood.com" },
  },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
  testnet: true,
});

export const localAnvil = defineChain({
  id: 31337,
  name: "Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  testnet: true,
});

/** Shape written by scripts/sync-deployments.mjs. lltv is a WAD integer string. */
export interface RawDeployment {
  chainId: number;
  deployedAtBlock: number;
  morpho: string;
  adaptiveCurveIrm: string;
  bundler3: string;
  generalAdapter1: string;
  swapper: string;
  usdg: string;
  usdgFeed: string;
  keeper: string;
  markets: {
    symbol: string;
    id: string;
    collateralToken: string;
    collateralDecimals: number;
    feed: string;
    oracle: string;
    lltv: string;
  }[];
}

export interface MarketParams {
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  lltv: bigint;
}

export interface SkateMarket {
  /** Collateral symbol, also the market's key in the UI (e.g. "NVDA"). */
  symbol: string;
  id: Hex;
  params: MarketParams;
  collateral: { address: Address; symbol: string; decimals: number; feed: Address };
  loan: { address: Address; symbol: "USDG"; decimals: 6; feed: Address };
}

export interface SkateDeployment {
  chainId: number;
  deployedAtBlock: number;
  morpho: Address;
  irm: Address;
  bundler3: Address;
  generalAdapter1: Address;
  swapper: Address;
  usdg: Address;
  markets: SkateMarket[];
}

function toDeployment(r: RawDeployment): SkateDeployment {
  const a = (x: string) => x as Address;
  return {
    chainId: r.chainId,
    deployedAtBlock: r.deployedAtBlock,
    morpho: a(r.morpho),
    irm: a(r.adaptiveCurveIrm),
    bundler3: a(r.bundler3),
    generalAdapter1: a(r.generalAdapter1),
    swapper: a(r.swapper),
    usdg: a(r.usdg),
    markets: r.markets.map((m) => ({
      symbol: m.symbol,
      id: m.id as Hex,
      params: {
        loanToken: a(r.usdg),
        collateralToken: a(m.collateralToken),
        oracle: a(m.oracle),
        irm: a(r.adaptiveCurveIrm),
        lltv: BigInt(m.lltv),
      },
      collateral: { address: a(m.collateralToken), symbol: m.symbol, decimals: m.collateralDecimals, feed: a(m.feed) },
      loan: { address: a(r.usdg), symbol: "USDG", decimals: 6, feed: a(r.usdgFeed) },
    })),
  };
}

export const deployments: Record<number, SkateDeployment> = Object.fromEntries(
  rawDeployments.map((r) => [r.chainId, toDeployment(r)]),
);

export function getDeployment(chainId: number): SkateDeployment {
  const d = deployments[chainId];
  if (!d) throw new Error(`Skate is not deployed on chain ${chainId}`);
  return d;
}

export function getMarket(d: SkateDeployment, symbol: string): SkateMarket {
  const m = d.markets.find((x) => x.symbol.toLowerCase() === symbol.toLowerCase());
  if (!m) throw new Error(`Unknown market ${symbol}`);
  return m;
}
