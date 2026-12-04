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
export const DEFAULT_BASE_RPC = 'https://base-rpc.publicnode.com,https://base-mainnet.public.blastapi.io,https://mainnet.base.org';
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

/**
 * Feeds with no mainnet round to copy every day, which the keeper accrues itself: a round a heartbeat, the last one
 * grown at the token's live yield (yields.ts), so the account factory's price guard (at most 5 days old) keeps passing.
 *  - MGLO, Midas Fasanara Global Open: mainnet's "mGLO/USD PriceLowered" feed publishes the fund's NAV about once a
 *    month (seven rounds from 2026-06-24 to 2026-11-25), far past that guard, so the testnet feed starts from its
 *    answer and grows at the rate of its last rounds.
 *  - SUSDE, Ethena's staked USDe: no market or feed on Robinhood Chain (mainnet's is plain USDe, which earns nothing
 *    to loop). A testnet-only strategy: USDG per sUSDe, grown at Ethena's published staking yield.
 */
export const ACCRUED_FEEDS: readonly FeedKey[] = ['MGLO', 'SUSDE'];

/**
 * Robinhood Chain mainnet's "mGLO/USD PriceLowered" feed (8 decimals), which the mainnet mGLO/USDG Morpho market
 * 0x93ed…8cdb prices with. Checked on-chain (description, decimals, rounds) on 2026-12-04. Read for mGLO's yield only.
 */
export const MAINNET_MGLO_FEED: Address = '0x713bA6049D09AB6E82A3d96a31e89B284F69C2f0';

/** mGLO's yield when the mainnet feed can't be read: 6.9%, its growth from 2026-09-25 to 2026-11-25. */
export const DEFAULT_MGLO_APY = 0.069;
/** sUSDe's yield when Ethena's API can't be read: 4.9%, its 30-day average on 2026-12-02. */
export const DEFAULT_SUSDE_APY = 0.049;

/** Trading hours per feed: stock feeds follow the 24/5 session; the rest trade 24/7. */
export const FEED_HOURS: Record<FeedKey, '24/5' | '24/7'> = {
  NVDA: '24/5',
  MSTR: '24/5',
  CBBTC: '24/7',
  SYRUPUSDG: '24/7',
  USDG: '24/7',
  MGLO: '24/7',
  SUSDE: '24/7',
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

/**
 * Matches the SDK's FEED_STALE_AFTER_S (Robinhood Chain's feedStaleAfterS): a round older than this is past its feed's
 * 24h heartbeat and grace, which the status reports as `testnetStale`.
 */
export const STALE_AFTER_S = 26 * 3_600;

/** Whether the feed's market trades now: the 24/5 session for stocks (holidays not modelled), always for the rest. */
export function feedMarketOpen(key: FeedKey, nowMs: number): boolean {
  return FEED_HOURS[key] === '24/7' || isUsEquity24x5Open(nowMs);
}

function apyVar(v: string | undefined, fallback: number): number {
  const s = v?.trim();
  const n = s ? Number(s) : NaN;
  return Number.isFinite(n) && n >= 0 && n < 1 ? n : fallback;
}

/** MGLO_APY and SUSDE_APY as decimal APYs, falling back to their defaults when unset or outside [0, 1). */
export const mgloApy = (env: Env): number => apyVar(env.MGLO_APY, DEFAULT_MGLO_APY);
export const susdeApy = (env: Env): number => apyVar(env.SUSDE_APY, DEFAULT_SUSDE_APY);

/** SYRUP_APY as a decimal APY, falling back to DEFAULT_SYRUP_APY when unset or outside [0, 1). */
export const syrupApy = (env: Env): number => apyVar(env.SYRUP_APY, DEFAULT_SYRUP_APY);

/** SPUSDG_APY as a decimal APY, falling back to DEFAULT_SPUSDG_APY when unset or outside [0, 1). */
export const spusdgApy = (env: Env): number => apyVar(env.SPUSDG_APY, DEFAULT_SPUSDG_APY);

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
