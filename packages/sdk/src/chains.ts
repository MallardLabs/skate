import { defineChain, type Chain } from "viem";
import { baseSepolia as viemBaseSepolia } from "viem/chains";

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

/** Robinhood Chain mainnet. No skate9 contracts here yet: the app only reads it (see mainnet.ts). */
export const robinhoodMainnet = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: {
    default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" },
  },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});

/**
 * Base Sepolia, where skate9 mirrors Base mainnet's Morpho stock markets (contracts/script/BaseMirror.sol). Reads go
 * to Tenderly's public gateway: Base's own public RPC answers eth_getLogs over 200 blocks at most (under 7 minutes),
 * Tenderly's over a million (about 23 days).
 */
export const baseSepolia = defineChain({
  ...viemBaseSepolia,
  rpcUrls: { default: { http: ["https://base-sepolia.gateway.tenderly.co", "https://sepolia.base.org"] } },
});

export const localAnvil = defineChain({
  id: 31337,
  name: "Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  testnet: true,
});

/** Every chain skate9 knows, by id. */
export const skateChains: Record<number, Chain> = {
  [robinhoodTestnet.id]: robinhoodTestnet,
  [robinhoodMainnet.id]: robinhoodMainnet,
  [baseSepolia.id]: baseSepolia,
  [localAnvil.id]: localAnvil,
};

/** What log scans and price history need to know about a chain's blocks and RPC. */
export interface ChainProfile {
  /** The widest eth_getLogs span the chain's default RPC answers. */
  logRange: bigint;
  /**
   * The widest span it answers for a query with a list (several addresses, or several values for one topic); 0 where
   * that isn't known, so every query asks one value per position.
   */
  logListRange: bigint;
  /** Blocks under the head every log read asks for again (a lagging node, a short reorg): about five minutes. */
  logReorgMargin: bigint;
  /** About an hour of blocks: price history's first look-back window, so a feed updating every few minutes shows. */
  blocksPerHour: bigint;
  /**
   * A collateral price older than this looks frozen (a notice hint only; the account factory's guard decides whether
   * a position may grow). Base mainnet's Coinbase stock feeds can go hours between updates in session.
   */
  feedStaleAfterS: number;
}

/**
 * Robinhood Chain (Arbitrum Orbit, ~0.11 s blocks): its public RPC answers 10M-block log ranges. Its Chainlink feeds
 * publish on a 0.5% move or a 24 h heartbeat, so a healthy one can be a day old: mainnet's rounds read on 2026-10-28 had
 * NVDA up to 20 h apart in session and cbBTC up to 24 h, and USDG and syrupUSDG publish once a day. A feed looks frozen
 * past that heartbeat and 2 h of grace, which is also how old the account factory's guard lets a feed be in session
 * (SESSION_PRICE_AGE). The testnet feeds carry mainnet's own times, so the same bound holds there.
 */
const ROBINHOOD: ChainProfile = {
  logRange: 10_000_000n,
  // "Narrow the block range, or send one value per position" past this (read 2026-12-04).
  logListRange: 100_000n,
  // Five minutes at ~0.11 s blocks (2,000 was 3.7). One log query spans 10M blocks, so the extra overlap costs none.
  logReorgMargin: 2_730n,
  blocksPerHour: 32_768n,
  feedStaleAfterS: 26 * 60 * 60,
};
/** Base (2 s blocks), through Tenderly's gateway: 150 blocks are five minutes. */
const BASE: ChainProfile = { logRange: 1_000_000n, logListRange: 0n, logReorgMargin: 150n, blocksPerHour: 1_800n, feedStaleAfterS: 6 * 60 * 60 };

const PROFILES: Record<number, ChainProfile> = {
  [robinhoodTestnet.id]: ROBINHOOD,
  [robinhoodMainnet.id]: ROBINHOOD,
  [baseSepolia.id]: BASE,
  8453: BASE,
};

/** The profile for `chainId`; Robinhood Chain's for a chain skate9 doesn't list (a local anvil node). */
export function chainProfile(chainId: number | undefined): ChainProfile {
  return (chainId !== undefined && PROFILES[chainId]) || ROBINHOOD;
}
