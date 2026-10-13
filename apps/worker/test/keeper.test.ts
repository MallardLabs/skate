import { describe, expect, it, vi } from 'vitest';
import * as client from '../src/client';
import {
  DEFAULT_SYRUP_APY,
  FEED_KEYS,
  feedMarketOpen,
  MAINNET_FEEDS,
  marketMaker,
  refreshSeconds,
  syrupApy,
  testnetFeeds,
} from '../src/keeper/config';
import {
  accrueAnswer,
  accruedRound,
  clampPublishedAt,
  decideUpdate,
  isStale,
  isUsEquity24x5Open,
  nextUsEquityOpen,
  type RoundData,
} from '../src/keeper/decide';
import { formatSummary, normalizePrivateKey, runKeeper } from '../src/keeper/run';

const round = (answer: bigint, updatedAt: bigint, decimals = 8): RoundData => ({ answer, updatedAt, decimals });
const BLOCK = 1_791_181_000n;

describe('clampPublishedAt', () => {
  it('passes through past timestamps', () => {
    expect(clampPublishedAt(BLOCK - 5n, BLOCK)).toEqual({ publishedAt: BLOCK - 5n, clamped: false });
    expect(clampPublishedAt(BLOCK, BLOCK)).toEqual({ publishedAt: BLOCK, clamped: false });
  });

  it('clamps timestamps ahead of the latest testnet block (setAnswer would revert FutureTimestamp)', () => {
    expect(clampPublishedAt(BLOCK + 3n, BLOCK)).toEqual({ publishedAt: BLOCK, clamped: true });
  });
});

describe('decideUpdate', () => {
  const REFRESH = 300n;
  const decide = (mainnet: RoundData, testnet: RoundData, marketOpen: boolean, block = BLOCK) =>
    decideUpdate({ mainnet, testnet, testnetBlockTimestamp: block, marketOpen, refreshSeconds: REFRESH });

  describe('market open: keep the testnet feed fresh', () => {
    it('skips when the answer is unchanged and the testnet round is fresh', () => {
      expect(decide(round(5n, BLOCK - 7200n), round(5n, BLOCK - 299n), true)).toEqual({ update: false, reason: 'fresh' });
    });

    it('re-stamps an unchanged answer with the testnet block time once the round is older than the refresh interval', () => {
      // Mainnet hasn't published for 2h (deviation-triggered feed) but the market is open.
      expect(decide(round(5n, BLOCK - 7200n), round(5n, BLOCK - 300n), true)).toEqual({
        update: true,
        answer: 5n,
        publishedAt: BLOCK,
        clamped: false,
        reason: 'refresh',
      });
    });

    it('pushes a changed answer immediately, stamped with the testnet block time', () => {
      expect(decide(round(23_500_000_000n, BLOCK - 10n), round(23_400_000_000n, BLOCK - 20n), true)).toEqual({
        update: true,
        answer: 23_500_000_000n,
        publishedAt: BLOCK,
        clamped: false,
        reason: 'answer changed',
      });
    });

    it('never stamps ahead of the testnet block, even if mainnet is ahead', () => {
      expect(decide(round(6n, BLOCK + 5n), round(5n, BLOCK - 20n), true)).toMatchObject({ update: true, publishedAt: BLOCK });
    });
  });

  describe('market closed: let the testnet feed go stale', () => {
    it('skips an unchanged answer even when the testnet round is hours old', () => {
      expect(decide(round(5n, BLOCK - 7200n), round(5n, BLOCK - 7200n), false)).toEqual({
        update: false,
        reason: 'market closed, answer unchanged',
      });
      expect(decide(round(5n, BLOCK - 60n), round(5n, BLOCK - 86_400n), false).update).toBe(false);
    });

    it("pushes a changed answer with mainnet's own publish time", () => {
      // e.g. a last mainnet round just after the Friday close.
      expect(decide(round(6n, BLOCK - 600n), round(5n, BLOCK - 1200n), false)).toEqual({
        update: true,
        answer: 6n,
        publishedAt: BLOCK - 600n,
        clamped: false,
        reason: 'answer changed',
      });
    });

    it('clamps a mainnet publish time that is ahead of the testnet block (FutureTimestamp guard)', () => {
      expect(decide(round(6n, BLOCK + 3n), round(5n, BLOCK - 1200n), false)).toEqual({
        update: true,
        answer: 6n,
        publishedAt: BLOCK,
        clamped: true,
        reason: 'answer changed',
      });
    });
  });

  it('refuses invalid sources in either state', () => {
    for (const open of [true, false]) {
      expect(decide(round(0n, BLOCK - 1n), round(1n, 0n), open)).toMatchObject({ update: false });
      expect(decide(round(-5n, BLOCK - 1n), round(1n, 0n), open)).toMatchObject({ update: false });
      expect(decide(round(5n, 0n), round(1n, 0n), open)).toMatchObject({ update: false, reason: 'mainnet feed has no round' });
      expect(decide(round(5n, BLOCK - 1n, 18), round(1n, 0n, 8), open)).toMatchObject({ update: false });
    }
  });
});

describe('syrupUSDG feed', () => {
  // Mainnet syrupUSDG / USDG exchange rate on 2026-10-12, 18 decimals, published daily.
  const RATE = 1_014_482_851_852_623_049n;
  const decide = (mainnet: RoundData, testnet: RoundData) =>
    decideUpdate({ mainnet, testnet, testnetBlockTimestamp: BLOCK, marketOpen: true, refreshSeconds: 300n });

  it("copies mainnet's daily exchange rate, and keeps the 24/7 feed fresh between rounds", () => {
    const mainnet = round(RATE, BLOCK - 36_000n, 18);
    expect(decide(mainnet, round(1_014_362_977_172_384_159n, BLOCK - 60n, 18))).toMatchObject({
      update: true,
      answer: RATE,
      publishedAt: BLOCK,
      reason: 'answer changed',
    });
    expect(decide(mainnet, round(RATE, BLOCK - 60n, 18))).toEqual({ update: false, reason: 'fresh' });
    expect(decide(mainnet, round(RATE, BLOCK - 300n, 18))).toMatchObject({ update: true, reason: 'refresh' });
  });

  describe('accrual at SYRUP_APY (mainnet rate unreadable)', () => {
    const YEAR = 365n * 86_400n;

    it('compounds the APY over time', () => {
      expect(accrueAnswer(100_000_000n, 0.05, YEAR)).toBe(105_000_000n);
      expect(accrueAnswer(100_000_000n, 0.05, 2n * YEAR)).toBe(110_250_000n);
      // Half a year at 5% is sqrt(1.05), not 2.5%.
      expect(accrueAnswer(100_000_000n, 0.05, YEAR / 2n)).toBe(102_469_507n);
      // Five minutes at 5%: +0.0000464%, about 4.7e11 of an 18-decimal answer.
      const fiveMinutes = accrueAnswer(RATE, 0.05, 300n) - RATE;
      expect(Number(fiveMinutes) / Number(RATE)).toBeCloseTo((Math.log(1.05) * 300) / (365 * 86_400), 11);
    });

    it('leaves the answer alone with no time or no yield', () => {
      expect(accrueAnswer(RATE, 0.05, 0n)).toBe(RATE);
      expect(accrueAnswer(RATE, 0, 86_400n)).toBe(RATE);
    });

    it('accrues only once the testnet round is due a refresh, so an outage costs one tx per interval', () => {
      const fresh = round(RATE, BLOCK - 299n, 18);
      expect(accruedRound(fresh, 0.05, BLOCK, 300n)).toBe(fresh);
      expect(decide(fresh, fresh)).toEqual({ update: false, reason: 'fresh' });

      const due = round(RATE, BLOCK - 3_600n, 18);
      const grown = accruedRound(due, 0.05, BLOCK, 300n);
      expect(grown).toEqual(round(accrueAnswer(RATE, 0.05, 3_600n), BLOCK, 18));
      expect(grown.answer).toBeGreaterThan(due.answer);
      expect(decide(grown, due)).toMatchObject({ update: true, answer: grown.answer, publishedAt: BLOCK });
    });
  });
});

describe('market hours', () => {
  it('flags rounds older than 30 minutes as stale', () => {
    const now = 1_791_181_000;
    expect(isStale(now - 60, now, 1800)).toBe(false);
    expect(isStale(BigInt(now - 1800), now, 1800)).toBe(false);
    expect(isStale(now - 1801, now, 1800)).toBe(true);
  });

  it('follows the 24/5 session in New York time (Sun 20:00 → Fri 20:00 ET)', () => {
    // October 2026 is EDT (UTC−4).
    expect(isUsEquity24x5Open(Date.UTC(2026, 9, 4, 23, 59))).toBe(false); // Sun 19:59 ET
    expect(isUsEquity24x5Open(Date.UTC(2026, 9, 5, 0, 0))).toBe(true); // Sun 20:00 ET
    expect(isUsEquity24x5Open(Date.UTC(2026, 9, 5, 6, 30))).toBe(true); // Mon 02:30 ET, overnight session
    expect(isUsEquity24x5Open(Date.UTC(2026, 9, 9, 23, 59))).toBe(true); // Fri 19:59 ET
    expect(isUsEquity24x5Open(Date.UTC(2026, 9, 10, 0, 0))).toBe(false); // Fri 20:00 ET
    expect(isUsEquity24x5Open(Date.UTC(2026, 9, 10, 15))).toBe(false); // Saturday
    // January is EST (UTC−5): Sunday 20:00 ET = Monday 01:00 UTC.
    expect(isUsEquity24x5Open(Date.UTC(2027, 0, 4, 0, 30))).toBe(false);
    expect(isUsEquity24x5Open(Date.UTC(2027, 0, 4, 1, 0))).toBe(true);
  });

  describe('nextUsEquityOpen', () => {
    const SUN_OPEN_EDT = Date.UTC(2026, 9, 5, 0, 0); // Sun 2026-10-04 20:00 EDT

    it('is null while the session is open', () => {
      expect(nextUsEquityOpen(SUN_OPEN_EDT)).toBeNull();
      expect(nextUsEquityOpen(Date.UTC(2026, 9, 7, 15))).toBeNull(); // Wednesday
      expect(nextUsEquityOpen(Date.UTC(2026, 9, 9, 23, 59))).toBeNull(); // Fri 19:59 ET
    });

    it('points at the coming Sunday 20:00 ET from the Friday close through Sunday afternoon', () => {
      const next = Date.UTC(2026, 9, 12, 0, 0); // Sun 2026-10-11 20:00 EDT
      expect(nextUsEquityOpen(Date.UTC(2026, 9, 10, 0, 0))).toBe(next); // Fri 20:00 ET, the close
      expect(nextUsEquityOpen(Date.UTC(2026, 9, 10, 15))).toBe(next); // Saturday
      expect(nextUsEquityOpen(Date.UTC(2026, 9, 11, 23, 59))).toBe(next); // Sun 19:59 ET
      expect(isUsEquity24x5Open(next)).toBe(true);
    });

    it('uses the offset in force at the open across DST changes', () => {
      // DST ends Sun 2026-11-01 02:00: Friday is EDT, the Sunday open is 20:00 EST = 01:00 UTC Monday.
      expect(nextUsEquityOpen(Date.UTC(2026, 9, 31, 1, 0))).toBe(Date.UTC(2026, 10, 2, 1, 0));
      // DST starts Sun 2027-03-14 02:00: Friday is EST, the Sunday open is 20:00 EDT = 00:00 UTC Monday.
      expect(nextUsEquityOpen(Date.UTC(2027, 2, 13, 2, 0))).toBe(Date.UTC(2027, 2, 15, 0, 0));
      // Winter: 20:00 EST.
      expect(nextUsEquityOpen(Date.UTC(2027, 0, 2, 12))).toBe(Date.UTC(2027, 0, 4, 1, 0));
    });

    it('is exported for the web app', () => {
      expect(client.nextUsEquityOpen).toBe(nextUsEquityOpen);
      expect(client.isUsEquity24x5Open).toBe(isUsEquity24x5Open);
    });
  });
});

describe('config', () => {
  it('skips unset, empty or invalid feed vars', () => {
    expect(
      testnetFeeds({
        FEED_NVDA: ' 0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15 ',
        FEED_MSTR: '',
        FEED_CBBTC: 'nope',
        FEED_SYRUPUSDG: '0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3',
      }),
    ).toEqual({
      NVDA: '0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15',
      MSTR: null,
      CBBTC: null,
      SYRUPUSDG: '0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3',
      USDG: null,
    });
  });

  it('mirrors a mainnet feed for every key; syrupUSDG copies the exchange rate the mainnet market prices with', () => {
    expect(FEED_KEYS).toEqual(['NVDA', 'MSTR', 'CBBTC', 'SYRUPUSDG', 'USDG']);
    expect(FEED_KEYS.every((k) => MAINNET_FEEDS[k])).toBe(true);
    expect(new Set(Object.values(MAINNET_FEEDS)).size).toBe(5);
    expect(MAINNET_FEEDS.SYRUPUSDG).toBe('0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3');
  });

  it('reads KEEPER_REFRESH_SECONDS with a 5-minute default', () => {
    expect(refreshSeconds({})).toBe(300);
    expect(refreshSeconds({ KEEPER_REFRESH_SECONDS: '120' })).toBe(120);
    expect(refreshSeconds({ KEEPER_REFRESH_SECONDS: 'abc' })).toBe(300);
    expect(refreshSeconds({ KEEPER_REFRESH_SECONDS: '0' })).toBe(300);
  });

  it('treats cbBTC/syrupUSDG/USDG as always open and stocks as 24/5', () => {
    const saturday = Date.UTC(2026, 9, 10, 15);
    expect(feedMarketOpen('CBBTC', saturday)).toBe(true);
    expect(feedMarketOpen('SYRUPUSDG', saturday)).toBe(true);
    expect(feedMarketOpen('USDG', saturday)).toBe(true);
    expect(feedMarketOpen('NVDA', saturday)).toBe(false);
    expect(feedMarketOpen('MSTR', saturday)).toBe(false);
    expect(feedMarketOpen('MSTR', Date.UTC(2026, 9, 5, 6, 30))).toBe(true);
  });

  it('reads SYRUP_APY with a default', () => {
    expect(syrupApy({})).toBe(DEFAULT_SYRUP_APY);
    expect(syrupApy({ SYRUP_APY: ' 0.065 ' })).toBe(0.065);
    expect(syrupApy({ SYRUP_APY: '0' })).toBe(0);
    for (const bad of ['', 'abc', '-0.01', '1', '6.5']) expect(syrupApy({ SYRUP_APY: bad })).toBe(DEFAULT_SYRUP_APY);
  });

  it('reads MARKET_MAKER, ignoring empty or invalid values', () => {
    expect(marketMaker({})).toBeNull();
    expect(marketMaker({ MARKET_MAKER: '' })).toBeNull();
    expect(marketMaker({ MARKET_MAKER: 'nope' })).toBeNull();
    expect(marketMaker({ MARKET_MAKER: ' 0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15 ' })).toBe('0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15');
  });

  it('logs the pool alignment step', () => {
    const base = { startedAt: 0, durationMs: 5, keeper: '0xabc', results: [] };
    expect(formatSummary({ ...base, align: { action: 'aligned', pools: [0, 2], txHash: '0xdef' } })).toContain('pools 0,2 aligned 0xdef');
    expect(formatSummary({ ...base, align: { action: 'skipped', reason: 'pools at the oracle price' } })).toContain('align skipped');
    expect(formatSummary({ ...base, align: { action: 'failed', error: 'boom' } })).toContain('align FAILED (boom)');
  });

  it('normalizes keeper keys', () => {
    const k = 'ab'.repeat(32);
    expect(normalizePrivateKey(k)).toBe(`0x${k}`);
    expect(normalizePrivateKey(`0x${k}`)).toBe(`0x${k}`);
    expect(normalizePrivateKey('0x1234')).toBeNull();
    expect(normalizePrivateKey(undefined)).toBeNull();
  });
});

describe('runKeeper', () => {
  it('logs and exits without a key, touching no RPC', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await runKeeper({});
    expect(s).toMatchObject({ keeper: null, error: 'KEEPER_PK not set; skipping run', results: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('KEEPER_PK not set'));
    fetchSpy.mockRestore();
    log.mockRestore();
  });

  it('skips every feed when no testnet feed is configured', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await runKeeper({ KEEPER_PK: '0x' + '11'.repeat(32), FEED_NVDA: '' });
    expect(s.results.map((r) => r.action)).toEqual(Array(5).fill('skipped'));
    expect(s.keeper).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
