// The testnet feeds carry mainnet's own publish time, so the account factory's price guard ages them as it ages
// mainnet's: a mainnet feed that stops publishing is refused on testnet when it would be on mainnet. Audit 2026-10-24
// lead 13 (the keeper used to stamp open markets with the testnet block time).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { feedMarketOpen, MAINNET_FEEDS } from '../src/keeper/config';
import { runKeeper } from '../src/keeper/run';
import { fakeFetch, fakeState, KEEPER_PK, MAINNET, MAINNET_2, PRIMARY, testDeployment, type FakeState } from './keeper-fake-chain';

const HOUR = 3_600n;
/** SkateAccountFactory.SESSION_PRICE_AGE, and the guard's age for cbBTC and USDG (SkateSystem's DAILY_PRICE_AGE). */
const GUARD_AGE = 26n * HOUR;

/**
 * SkateAccountFactory._checkGuard's age rule (contracts/src/SkateAccountFactory.sol): at most GUARD_AGE old, and while a
 * session market is closed, that fresh when the session closed (`closedSince`).
 */
const guardTakes = (updatedAt: bigint, now: bigint, closedSince: bigint | null = null) =>
  updatedAt <= now && now - updatedAt <= (closedSince === null ? GUARD_AGE : now - closedSince + GUARD_AGE);

const lc = (a: string) => a.toLowerCase();

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const env = (feeds: { cbbtc?: string; nvda?: string }) => ({
  KEEPER_PK,
  TESTNET_RPC_URL: PRIMARY,
  MAINNET_RPC_URL: `${MAINNET},${MAINNET_2}`,
  FEED_NVDA: feeds.nvda ?? '',
  FEED_MSTR: '',
  FEED_CBBTC: feeds.cbbtc ?? '',
  FEED_SYRUPUSDG: '',
  FEED_USDG: '',
});
const serve = (s: FakeState) => vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {} }));

describe('a testnet feed ages as its mainnet feed does (lead 13)', () => {
  it("copies a round with mainnet's publish time, and lets a dead mainnet round age out on testnet when it does on mainnet", async () => {
    const FEED = '0x00000000000000000000000000000000000fee12';
    const CBBTC = lc(MAINNET_FEEDS.CBBTC!);
    const s = fakeState(testDeployment());
    const published = s.now - HOUR;
    s.rounds.set(CBBTC, { answer: 101_000n * 10n ** 8n, updatedAt: published });
    s.rounds.set(FEED, { answer: 100_000n * 10n ** 8n, updatedAt: s.now - 7n * HOUR });
    serve(s);
    await runKeeper(env({ cbbtc: FEED }));
    expect(s.sent.map((t) => t.args)).toEqual([[101_000n * 10n ** 8n, published]]);

    // Then mainnet's feed stops. Every minute the market stays open (cbBTC trades 24/7), and nothing is written.
    for (const later of [25n * HOUR, GUARD_AGE, GUARD_AGE + 1n]) {
      s.now = published + later;
      s.sent.length = 0;
      const summary = await runKeeper(env({ cbbtc: FEED }));
      expect(s.sent).toEqual([]);
      expect(summary.results.find((r) => r.feed === 'CBBTC')).toMatchObject({ action: 'skipped', reason: 'no newer mainnet round' });
      const testnet = s.rounds.get(FEED)!.updatedAt;
      expect(testnet).toBe(published);
      expect(guardTakes(testnet, s.now)).toBe(guardTakes(published, s.now));
    }
    expect(guardTakes(s.rounds.get(FEED)!.updatedAt, s.now)).toBe(false);
  });

  it('keeps a stock round that died before the close refused all weekend, as mainnet does', async () => {
    const FEED = '0x00000000000000000000000000000000000fee13';
    const NVDA = lc(MAINNET_FEEDS.NVDA!);
    const THU = 1_791_417_600n; // Thursday 2026-10-08 00:00 UTC
    const FRI_0200 = 1_791_511_200n; // Friday 02:00 UTC, in session
    const CLOSE = 1_791_590_400n; // Saturday 00:00 UTC, when the factory's session closes
    const s = fakeState(testDeployment());
    const answer = 180n * 10n ** 8n;
    // The testnet feed holds mainnet's last round, from Thursday 00:00; mainnet publishes nothing after it.
    s.rounds.set(NVDA, { answer, updatedAt: THU });
    s.rounds.set(FEED, { answer, updatedAt: THU });
    serve(s);
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const at of [FRI_0200, CLOSE + 12n * HOUR]) {
      vi.setSystemTime(Number(at) * 1000);
      s.now = at;
      expect(feedMarketOpen('NVDA', Date.now())).toBe(at === FRI_0200);
      await runKeeper(env({ nvda: FEED }));
    }
    expect(s.sent).toEqual([]);
    const testnet = s.rounds.get(FEED)!.updatedAt;
    expect(testnet).toBe(THU);
    // Over the weekend the factory wants the feed fresh at the close: mainnet's Thursday round isn't, and nor is testnet's.
    expect(guardTakes(THU, CLOSE + 12n * HOUR, CLOSE)).toBe(false);
    expect(guardTakes(testnet, CLOSE + 12n * HOUR, CLOSE)).toBe(false);
  });
});
