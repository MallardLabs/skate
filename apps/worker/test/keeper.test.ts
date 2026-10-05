import { describe, expect, it, vi } from 'vitest';
import { feedMarketOpen, refreshSeconds, testnetFeeds } from '../src/keeper/config';
import { clampPublishedAt, decideUpdate, isStale, isUsEquity24x5Open, type RoundData } from '../src/keeper/decide';
import { normalizePrivateKey, runKeeper } from '../src/keeper/run';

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
});

describe('config', () => {
  it('skips unset, empty or invalid feed vars', () => {
    expect(
      testnetFeeds({ FEED_NVDA: ' 0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15 ', FEED_MSTR: '', FEED_CBBTC: 'nope' }),
    ).toEqual({ NVDA: '0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15', MSTR: null, CBBTC: null, USDG: null });
  });

  it('reads KEEPER_REFRESH_SECONDS with a 5-minute default', () => {
    expect(refreshSeconds({})).toBe(300);
    expect(refreshSeconds({ KEEPER_REFRESH_SECONDS: '120' })).toBe(120);
    expect(refreshSeconds({ KEEPER_REFRESH_SECONDS: 'abc' })).toBe(300);
    expect(refreshSeconds({ KEEPER_REFRESH_SECONDS: '0' })).toBe(300);
  });

  it('treats cbBTC/USDG as always open and stocks as 24/5', () => {
    const saturday = Date.UTC(2026, 9, 10, 15);
    expect(feedMarketOpen('CBBTC', saturday)).toBe(true);
    expect(feedMarketOpen('USDG', saturday)).toBe(true);
    expect(feedMarketOpen('NVDA', saturday)).toBe(false);
    expect(feedMarketOpen('MSTR', Date.UTC(2026, 9, 5, 6, 30))).toBe(true);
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
    expect(s.results.map((r) => r.action)).toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
    expect(s.keeper).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
