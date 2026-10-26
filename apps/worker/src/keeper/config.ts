import { isAddress, parseAbi, type Address } from 'viem';
import type { Env } from '../env';
import type { FeedKey } from '../types';
import { isUsEquity24x5Open } from './decide';

export const DEFAULT_MAINNET_RPC = 'https://rpc.mainnet.chain.robinhood.com';
export const DEFAULT_TESTNET_RPC = 'https://rpc.testnet.chain.robinhood.com';
/**
 * Base mainnet (the mirror keeper reads the markets it copies there) and Base Sepolia (the mirror, signed on through the
 * first entry). Base Sepolia's own RPC answers eth_getLogs over 200 blocks at most; Tenderly's gateway over a million.
 */
export const DEFAULT_BASE_RPC = 'https://mainnet.base.org,https://base-rpc.publicnode.com';
export const DEFAULT_BASE_SEPOLIA_RPC = 'https://sepolia.base.org,https://base-sepolia.gateway.tenderly.co';

/**
 * Robinhood Chain mainnet (4663) Chainlink feeds the keeper mirrors, 8 decimals unless noted. Stock feeds only publish
 * during 24/5 hours. Addresses from Chainlink's Robinhood feed list, each checked on-chain (description, decimals) on
 * 2026-10-12. A key without a feed is skipped.
 */
export const MAINNET_FEEDS: Partial<Record<FeedKey, Address>> = {
  NVDA: '0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15', // RHNVDA / USD
  MSTR: '0x396118bdFB181e6240E74D243F266B061c0edc3D', // Robinhood MSTR / USD
  CBBTC: '0x0009cD492adf8167f9eEBf1293556A673530a21a', // CBBTC / USD
  // syrupUSDG / USDG Exchange Rate, 18 decimals: USDG per syrupUSDG (Maple's yield, ~1.0145 and rising, published
  // daily). The feed the mainnet syrupUSDG/USDG Morpho market (0x919a…61c7) prices with; the testnet feed copies it.
  SYRUPUSDG: '0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3',
  USDG: '0x61B7e5650328764B076A108EFF5fa7282a1B9aD2', // USDG / USD
};

/** Trading hours per feed: stock feeds follow the 24/5 session; cbBTC, syrupUSDG and USDG trade 24/7. */
export const FEED_HOURS: Record<FeedKey, '24/5' | '24/7'> = {
  NVDA: '24/5',
  MSTR: '24/5',
  CBBTC: '24/7',
  SYRUPUSDG: '24/7',
  USDG: '24/7',
};

/**
 * syrupUSDG's yield when the mainnet exchange rate can't be read: 5.0%, its native APY in docs/rates.md (the mainnet
 * feed's 30-day growth to 2026-10-12, matching Maple's API and the Ethereum vault).
 */
export const DEFAULT_SYRUP_APY = 0.05;

/**
 * Robinhood Chain mainnet ERC-4626 vaults that testnet vault markets follow, by market symbol: the vault keeper copies
 * their savings rate (vsr) onto the testnet's mock vault, and /v1/yields reports it. Checked on-chain (name, symbol,
 * decimals, asset) on 2026-10-19.
 */
export const MAINNET_VAULTS: Partial<Record<string, Address>> = {
  // Spark Savings USDG (spUSDG), 6 decimals on USDG, in Spark's address registry (SPARK_VAULT_V2_SPUSDG). The mainnet
  // spUSDG/USDG Morpho market (0x0309…4114) prices with this vault itself.
  spUSDG: '0xde770c84FE66E063336b31737cFE9790f18c4087',
};

/** spUSDG's yield when the mainnet vault can't be read: 3.8%, Spark's savings rate on 2026-10-19. */
export const DEFAULT_SPUSDG_APY = 0.038;

export const FEED_KEYS = Object.keys(FEED_HOURS) as FeedKey[];

/** Matches the SDK's FEED_STALE_AFTER_S: a round older than this is reported as `stale` ("market closed"). */
export const STALE_AFTER_S = 30 * 60;

/** Default re-stamp interval while a market is open (must stay well under STALE_AFTER_S). */
export const DEFAULT_REFRESH_S = 5 * 60;

export function feedMarketOpen(key: FeedKey, nowMs: number): boolean {
  return FEED_HOURS[key] === '24/7' || isUsEquity24x5Open(nowMs);
}

function apyVar(v: string | undefined, fallback: number): number {
  const s = v?.trim();
  const n = s ? Number(s) : NaN;
  return Number.isFinite(n) && n >= 0 && n < 1 ? n : fallback;
}

/** SYRUP_APY as a decimal APY, falling back to DEFAULT_SYRUP_APY when unset or outside [0, 1). */
export const syrupApy = (env: Env): number => apyVar(env.SYRUP_APY, DEFAULT_SYRUP_APY);

/** SPUSDG_APY as a decimal APY, falling back to DEFAULT_SPUSDG_APY when unset or outside [0, 1). */
export const spusdgApy = (env: Env): number => apyVar(env.SPUSDG_APY, DEFAULT_SPUSDG_APY);

/** KEEPER_REFRESH_SECONDS, falling back to 5 min when unset or invalid. */
export function refreshSeconds(env: Env): number {
  const n = Number(env.KEEPER_REFRESH_SECONDS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_REFRESH_S;
}

/** Chainlink AggregatorV3 subset + SkateMockFeed writer (contracts/src/mocks/SkateMockFeed.sol). */
export const FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)',
  'function setAnswer(int256 answer, uint256 publishedAt)',
  'error NotUpdater()',
  'error InvalidAnswer()',
  'error FutureTimestamp()',
]);

/** Testnet SkateMarketMaker (contracts/src/mocks/SkateMarketMaker.sol): pools off the oracle, and the fix. */
export const MARKET_MAKER_ABI = parseAbi(['function misaligned() view returns (uint256[])', 'function alignAll()']);

/** MARKET_MAKER as an address, or null when unset/empty/invalid. */
export function marketMaker(env: Env): Address | null {
  const s = env.MARKET_MAKER?.trim();
  return s && isAddress(s) ? (s as Address) : null;
}

/** Testnet mock feed address per key, or null when the var is unset/empty/invalid. */
export function testnetFeeds(env: Env): Record<FeedKey, Address | null> {
  const pick = (v: string | undefined): Address | null => {
    const s = v?.trim();
    return s && isAddress(s) ? (s as Address) : null;
  };
  return Object.fromEntries(FEED_KEYS.map((k) => [k, pick(env[`FEED_${k}`])])) as Record<FeedKey, Address | null>;
}
