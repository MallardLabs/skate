import { describe, expect, it, vi } from 'vitest';
import * as client from '../src/client';
import {
  DEFAULT_SYRUP_APY,
  FEED_KEYS,
  feedMarketOpen,
  ACCRUED_FEEDS,
  MAINNET_FEEDS,
  marketMaker,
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
  jumpBps,
  MAINNET_HEARTBEAT_S,
  MAX_JUMP_BPS,
  MAX_WINDOW_MOVE_BPS,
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
  const decide = (mainnet: RoundData, testnet: RoundData, block = BLOCK) => decideUpdate({ mainnet, testnet, testnetBlockTimestamp: block });

  describe("copies each mainnet round with mainnet's own publish time (2026-10-24 lead 13)", () => {
    it('pushes a changed answer stamped when mainnet published it', () => {
      expect(decide(round(23_500_000_000n, BLOCK - 7_200n), round(23_400_000_000n, BLOCK - 20_000n))).toEqual({
        update: true,
        answer: 23_500_000_000n,
        publishedAt: BLOCK - 7_200n,
        clamped: false,
        reason: 'answer changed',
      });
    });

    it("copies mainnet's heartbeat (the same answer, a newer round) with its time", () => {
      expect(decide(round(5n, BLOCK - 60n), round(5n, BLOCK - 86_400n))).toEqual({
        update: true,
        answer: 5n,
        publishedAt: BLOCK - 60n,
        clamped: false,
        reason: 'new round',
      });
    });

    it('never re-stamps: the round the feed already has stays as old as it is on mainnet', () => {
      // Mainnet hasn't published for 20 h (a quiet stock in session): nothing to write.
      expect(decide(round(5n, BLOCK - 72_000n), round(5n, BLOCK - 72_000n))).toEqual({ update: false, reason: 'no newer mainnet round' });
    });

    it('clamps a mainnet publish time that is ahead of the testnet block (FutureTimestamp guard)', () => {
      expect(decide(round(6n, BLOCK + 3n), round(5n, BLOCK - 1200n))).toEqual({
        update: true,
        answer: 6n,
        publishedAt: BLOCK,
        clamped: true,
        reason: 'answer changed',
      });
    });
  });

  it('refuses invalid sources', () => {
    expect(decide(round(0n, BLOCK - 1n), round(1n, 0n))).toMatchObject({ update: false });
    expect(decide(round(-5n, BLOCK - 1n), round(1n, 0n))).toMatchObject({ update: false });
    expect(decide(round(5n, 0n), round(1n, 0n))).toMatchObject({ update: false, reason: 'mainnet feed has no round' });
    expect(decide(round(5n, BLOCK - 1n, 18), round(1n, 0n, 8))).toMatchObject({ update: false });
  });
});

describe('decideUpdate guards (a bad mainnet read never reaches the testnet feed)', () => {
  const decide = (mainnet: RoundData, testnet: RoundData) => decideUpdate({ mainnet, testnet, testnetBlockTimestamp: BLOCK });
  const PRICE = 18_000_000_000n;

  it('measures a jump in bps of the testnet answer', () => {
    expect(jumpBps(100n, 120n)).toBe(2_000n);
    expect(jumpBps(100n, 80n)).toBe(2_000n);
    expect(jumpBps(100n, 1n)).toBe(9_900n);
  });

  it('copies a move up to 20% either way', () => {
    expect(decide(round((PRICE * 12n) / 10n, BLOCK - 10n), round(PRICE, BLOCK - 20n))).toMatchObject({ update: true });
    expect(decide(round((PRICE * 8n) / 10n, BLOCK - 10n), round(PRICE, BLOCK - 20n))).toMatchObject({ update: true });
  });

  it('skips an answer more than 20% from the testnet round, and says why', () => {
    const up = decide(round((PRICE * 12n) / 10n + 1n, BLOCK - 10n), round(PRICE, BLOCK - 20n));
    expect(up).toMatchObject({ update: false, reason: expect.stringContaining('jumps 20% from the testnet round') });
    expect(decide(round(1n, BLOCK - 10n), round(PRICE, BLOCK - 20n))).toMatchObject({
      update: false,
      reason: 'answer jumps 99.99% from the testnet round (max 20%)',
    });
    expect(decide(round(PRICE * 1000n, BLOCK - 10n), round(PRICE, BLOCK - 20n))).toMatchObject({ update: false });
    expect(MAX_JUMP_BPS).toBe(2_000n);
  });

  it('takes any answer while the testnet feed has no round yet', () => {
    expect(decide(round(PRICE, BLOCK - 10n), round(0n, 0n))).toMatchObject({ update: true, answer: PRICE });
  });

  it('copies a mainnet round past its heartbeat as it is, so the guard refuses it on testnet as on mainnet', () => {
    // The keeper was down two days, and mainnet's feed stopped a day and a half ago: the testnet feed takes that round
    // with its own old time, not a fresh one.
    expect(decide(round(PRICE + 1n, BLOCK - 36n * 3_600n), round(PRICE, BLOCK - 48n * 3_600n))).toMatchObject({
      update: true,
      publishedAt: BLOCK - 36n * 3_600n,
    });
  });
});

describe('decideUpdate over time (A:F-11, B:L-58, A:H635)', () => {
  const PRICE = 18_000_000_000n;
  const decide = (mainnet: RoundData, testnet: RoundData, extra: { anchor?: bigint } = {}) =>
    decideUpdate({ mainnet, testnet, testnetBlockTimestamp: BLOCK, anchor: extra.anchor });

  it("bounds the move against where the feed stood when the window began, not against the keeper's own last write", () => {
    // Already moved 15% this window; another 9% would take it 25% from the window's start.
    const testnet = round((PRICE * 115n) / 100n, BLOCK - 60n);
    const next = round((PRICE * 125n) / 100n, BLOCK - 10n);
    expect(decide(next, testnet)).toMatchObject({ update: true });
    expect(decide(next, testnet, { anchor: PRICE })).toEqual({
      update: false,
      reason: 'answer moves 25% in this window (max 20% per 6 h)',
      moveBps: 2_500n,
    });
    expect(decide(round((PRICE * 119n) / 100n, BLOCK - 10n), testnet, { anchor: PRICE })).toMatchObject({ update: true });
    expect(MAX_WINDOW_MOVE_BPS).toBe(2_000n);
  });

  it('never stamps a round older than the one the feed has', () => {
    // An older keeper stamped the testnet round with the block time: mainnet's own time is older than that.
    expect(decide(round(PRICE + 1n, BLOCK - 900n), round(PRICE, BLOCK - 600n))).toEqual({
      update: false,
      reason: 'older than the testnet round',
    });
    // A testnet round stamped ahead of the block read (a lagging RPC): nothing goes back in time.
    expect(decide(round(PRICE + 1n, BLOCK - 10n), round(PRICE, BLOCK + 5n))).toMatchObject({ update: false, reason: 'older than the testnet round' });
  });

  it('never copies a mainnet round older than the newest one the feed took, though the market is open', () => {
    // R2 (BLOCK - 60) was copied with its own time; then two lagging providers agree on R1 again.
    const testnet = round(PRICE + 500n, BLOCK - 60n);
    const r1 = round(PRICE, BLOCK - 600n);
    const input = { testnet, testnetBlockTimestamp: BLOCK, lastMainnetAt: BLOCK - 60n };
    expect(decideUpdate({ ...input, mainnet: r1 })).toEqual({ update: false, reason: 'older than the mainnet round copied' });
    // R2 itself, or a newer round, goes on as before.
    expect(decideUpdate({ ...input, mainnet: round(PRICE + 500n, BLOCK - 60n) })).toEqual({ update: false, reason: 'no newer mainnet round' });
    expect(decideUpdate({ ...input, mainnet: round(PRICE + 900n, BLOCK - 5n) })).toMatchObject({ update: true, answer: PRICE + 900n });
  });
});

describe('syrupUSDG feed', () => {
  // Mainnet syrupUSDG / USDG exchange rate on 2026-10-12, 18 decimals, published daily.
  const RATE = 1_014_482_851_852_623_049n;
  const decide = (mainnet: RoundData, testnet: RoundData) => decideUpdate({ mainnet, testnet, testnetBlockTimestamp: BLOCK });

  it("copies mainnet's daily exchange rate with mainnet's time, and writes nothing between its rounds", () => {
    const mainnet = round(RATE, BLOCK - 36_000n, 18);
    expect(decide(mainnet, round(1_014_362_977_172_384_159n, BLOCK - 122_400n, 18))).toMatchObject({
      update: true,
      answer: RATE,
      publishedAt: BLOCK - 36_000n,
      reason: 'answer changed',
    });
    expect(decide(mainnet, mainnet)).toEqual({ update: false, reason: 'no newer mainnet round' });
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

    it("accrues only once the testnet round is a heartbeat old, as often as mainnet's rate publishes", () => {
      const fresh = round(RATE, BLOCK - MAINNET_HEARTBEAT_S + 1n, 18);
      expect(accruedRound(fresh, 0.05, BLOCK, MAINNET_HEARTBEAT_S)).toBe(fresh);
      expect(decide(fresh, fresh)).toEqual({ update: false, reason: 'no newer mainnet round' });

      const due = round(RATE, BLOCK - MAINNET_HEARTBEAT_S, 18);
      const grown = accruedRound(due, 0.05, BLOCK, MAINNET_HEARTBEAT_S);
      expect(grown).toEqual(round(accrueAnswer(RATE, 0.05, MAINNET_HEARTBEAT_S), BLOCK, 18));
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
      MGLO: null,
      SUSDE: null,
    });
  });

  it('mirrors a mainnet feed for every key but the two the keeper accrues; syrupUSDG copies the exchange rate the mainnet market prices with', () => {
    expect(FEED_KEYS).toEqual(['NVDA', 'MSTR', 'CBBTC', 'SYRUPUSDG', 'USDG', 'MGLO', 'SUSDE']);
    expect(ACCRUED_FEEDS).toEqual(['MGLO', 'SUSDE']);
    expect(FEED_KEYS.every((k) => !!MAINNET_FEEDS[k] !== ACCRUED_FEEDS.includes(k))).toBe(true);
    expect(new Set(Object.values(MAINNET_FEEDS)).size).toBe(5);
    expect(MAINNET_FEEDS.SYRUPUSDG).toBe('0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3');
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
    expect(s.results.map((r) => r.action)).toEqual(Array(7).fill('skipped'));
    expect(s.keeper).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
