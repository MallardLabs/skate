import { isAddress, parseAbi, type Address } from 'viem';
import type { Env } from '../env';
import type { FeedKey } from '../types';
import { isUsEquity24x5Open } from './decide';

export const DEFAULT_MAINNET_RPC = 'https://rpc.mainnet.chain.robinhood.com';
export const DEFAULT_TESTNET_RPC = 'https://rpc.testnet.chain.robinhood.com';

/** Robinhood Chain mainnet (4663) Chainlink feeds, 8 decimals. Stock feeds only publish during 24/5 hours. */
export const MAINNET_FEEDS: Record<FeedKey, Address> = {
  NVDA: '0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15',
  MSTR: '0x396118bdFB181e6240E74D243F266B061c0edc3D',
  CBBTC: '0x0009cD492adf8167f9eEBf1293556A673530a21a',
  USDG: '0x61B7e5650328764B076A108EFF5fa7282a1B9aD2',
};

export const FEED_KEYS = Object.keys(MAINNET_FEEDS) as FeedKey[];

/** Trading hours per feed: stock feeds follow the 24/5 session, the rest trade 24/7. */
export const FEED_HOURS: Record<FeedKey, '24/5' | '24/7'> = { NVDA: '24/5', MSTR: '24/5', CBBTC: '24/7', USDG: '24/7' };

/** Matches SkateOracleSwapper's staleAfter: a round older than this is reported as `stale`. */
export const STALE_AFTER_S = 30 * 60;

/** Default re-stamp interval while a market is open (must stay well under STALE_AFTER_S). */
export const DEFAULT_REFRESH_S = 5 * 60;

export function feedMarketOpen(key: FeedKey, nowMs: number): boolean {
  return FEED_HOURS[key] === '24/7' || isUsEquity24x5Open(nowMs);
}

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

/** Testnet mock feed address per key, or null when the var is unset/empty/invalid. */
export function testnetFeeds(env: Env): Record<FeedKey, Address | null> {
  const pick = (v: string | undefined): Address | null => {
    const s = v?.trim();
    return s && isAddress(s) ? (s as Address) : null;
  };
  return {
    NVDA: pick(env.FEED_NVDA),
    MSTR: pick(env.FEED_MSTR),
    CBBTC: pick(env.FEED_CBBTC),
    USDG: pick(env.FEED_USDG),
  };
}
