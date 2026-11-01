// The price keeper's stored bounds (keeper:anchors:v1): each feed's window anchor and the newest mainnet round it took.
// Audit 2026-10-24 leads 11 (a failed read of them) and 12 (a mainnet round stamped in the future).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { MAINNET_FEEDS } from '../src/keeper/config';
import { decideUpdate, MAX_AHEAD_S, type RoundData } from '../src/keeper/decide';
import { runKeeper } from '../src/keeper/run';
import { asKv, fakeKv, type FakeKv } from './fake-kv';
import { fakeFetch, fakeState, KEEPER_PK, MAINNET, MAINNET_2, PRIMARY, testDeployment, type FakeState } from './keeper-fake-chain';

const ANCHORS = 'keeper:anchors:v1';
const FEED = '0x00000000000000000000000000000000000fee11';
const MAINNET_3 = 'https://mainnet-3.rpc.invalid';
const MAINNETS = `${MAINNET},${MAINNET_2},${MAINNET_3}`;
const CBBTC_MAINNET = MAINNET_FEEDS.CBBTC!.toLowerCase();
const PRICE = 101_000n * 10n ** 8n;

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Only cbBTC, which trades 24/7, so nothing here depends on the wall clock's session. */
const env = (kv: FakeKv) => ({
  KEEPER_PK,
  TESTNET_RPC_URL: PRIMARY,
  MAINNET_RPC_URL: MAINNETS,
  FEED_NVDA: '',
  FEED_MSTR: '',
  FEED_CBBTC: FEED,
  FEED_SYRUPUSDG: '',
  FEED_USDG: '',
  KEEPER: asKv(kv),
});

/** A mainnet RPC that serves this cbBTC round instead of the chain's. */
const serving = (answer: bigint, updatedAt: bigint) => ({
  liar: (fn: string, to: string) => (fn === 'latestRoundData' && to === CBBTC_MAINNET ? { value: [1n, answer, updatedAt, updatedAt, 1n] } : undefined),
});

/** `kv` whose first `failures` reads of the anchors reject, as KV does when it can't be reached. */
function flaky(kv: FakeKv, failures: number): FakeKv {
  let left = failures;
  return { ...kv, get: (key: string) => (key === ANCHORS && left-- > 0 ? Promise.reject(new Error('KV GET failed: 503')) : kv.get(key)) };
}

const stored = (kv: FakeKv) => JSON.parse(kv.store.get(ANCHORS)!.value) as Record<string, { answer: string; at: number; mainnetAt?: number }>;

describe('a failed read of the anchors (lead 11)', () => {
  const WINDOW = 100_000n * 10n ** 8n;
  /** The window began at 100,000 an hour ago and the feed already moved 18% in it; mainnet is at 125,000 now. */
  const chain = () => {
    const s = fakeState(testDeployment());
    s.rounds.set(CBBTC_MAINNET, { answer: 125_000n * 10n ** 8n, updatedAt: s.now - 30n });
    s.rounds.set(FEED, { answer: 118_000n * 10n ** 8n, updatedAt: s.now - 600n });
    return s;
  };
  const seed = async (kv: FakeKv, s: FakeState) => {
    const anchors = { CBBTC: { answer: String(WINDOW), at: Date.now() - 3_600_000, mainnetAt: Number(s.now - 600n) } };
    await kv.put(ANCHORS, JSON.stringify(anchors), { expirationTtl: 7 * 86_400 });
    return JSON.stringify(anchors);
  };
  const honest = { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {}, [MAINNET_3]: {} };

  it("copies nothing (a fresh window would take the move past this one's bound) and leaves the stored anchors alone", async () => {
    const s = chain();
    const kv = fakeKv();
    const before = await seed(kv, s);
    vi.stubGlobal('fetch', fakeFetch(s, honest));
    const summary = await runKeeper(env(flaky(kv, 2)));
    expect(s.sent).toEqual([]);
    expect(kv.store.get(ANCHORS)!.value).toBe(before);
    expect(summary.error).toBe(`${ANCHORS} unreadable (KV GET failed: 503); copying nothing`);
  });

  it('leaves the window alone too when there is nothing to copy', async () => {
    const s = chain();
    s.rounds.set(CBBTC_MAINNET, { ...s.rounds.get(FEED)! });
    const kv = fakeKv();
    const before = await seed(kv, s);
    vi.stubGlobal('fetch', fakeFetch(s, honest));
    await runKeeper(env(flaky(kv, 2)));
    expect(kv.ops.filter((o) => o === `put ${ANCHORS}`)).toHaveLength(1);
    expect(kv.store.get(ANCHORS)!.value).toBe(before);
  });

  it('reads them again once, so one failed read costs nothing', async () => {
    const s = chain();
    const kv = fakeKv();
    await seed(kv, s);
    vi.stubGlobal('fetch', fakeFetch(s, honest));
    const summary = await runKeeper(env(flaky(kv, 1)));
    expect(s.sent).toEqual([]);
    expect(summary.error).toBeUndefined();
    expect(summary.results.find((r) => r.feed === 'CBBTC')).toMatchObject({ action: 'skipped', reason: 'answer moves 25% in this window (max 20% per 6 h)' });
    expect(stored(kv).CBBTC).toMatchObject({ answer: String(WINDOW), mainnetAt: Number(s.now - 600n) });
  });
});

describe('a mainnet round ahead of the testnet clock (lead 12)', () => {
  const round = (answer: bigint, updatedAt: bigint): RoundData => ({ answer, updatedAt, decimals: 8 });
  const BLOCK = 1_800_000_000n;

  it('is refused past MAX_AHEAD_S, and clamped within it', () => {
    const input = { testnet: round(PRICE, BLOCK - 600n), testnetBlockTimestamp: BLOCK };
    expect(decideUpdate({ ...input, mainnet: round(PRICE + 1n, BLOCK + MAX_AHEAD_S + 1n) })).toEqual({
      update: false,
      reason: 'mainnet round is ahead of the testnet clock',
    });
    expect(decideUpdate({ ...input, mainnet: round(PRICE + 1n, BLOCK + MAX_AHEAD_S) })).toMatchObject({
      update: true,
      publishedAt: BLOCK,
      clamped: true,
    });
  });

  it("doesn't become the round the feed took, so later rounds still copy", async () => {
    const s = fakeState(testDeployment());
    const kv = fakeKv();
    s.rounds.set(CBBTC_MAINNET, { answer: PRICE, updatedAt: s.now - 30n });
    s.rounds.set(FEED, { answer: PRICE, updatedAt: s.now - 60n });
    // Two of three providers agree on today's answer stamped a day ahead.
    const ahead = serving(PRICE, s.now + 86_400n);
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: ahead, [MAINNET_3]: ahead }));
    const first = await runKeeper(env(kv));
    expect(s.sent).toEqual([]);
    expect(first.results.find((r) => r.feed === 'CBBTC')).toMatchObject({ action: 'skipped', reason: 'mainnet round is ahead of the testnet clock' });
    expect(stored(kv).CBBTC!.mainnetAt).toBeUndefined();

    // Then all three serve mainnet again, which moved 1%.
    s.rounds.set(CBBTC_MAINNET, { answer: (PRICE * 101n) / 100n, updatedAt: s.now - 5n });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {}, [MAINNET_3]: {} }));
    await runKeeper(env(kv));
    expect(s.sent.map((t) => t.args)).toEqual([[(PRICE * 101n) / 100n, s.now - 5n]]);
    expect(stored(kv).CBBTC!.mainnetAt).toBe(Number(s.now - 5n));
  });

  it('drops a stored cursor past the testnet clock (one an older keeper wrote), and the next round taken replaces it', async () => {
    const s = fakeState(testDeployment());
    const kv = fakeKv();
    // A millisecond timestamp stored as seconds.
    await kv.put(ANCHORS, JSON.stringify({ CBBTC: { answer: String(PRICE), at: Date.now() - 60_000, mainnetAt: Number(s.now) * 1000 } }));
    s.rounds.set(CBBTC_MAINNET, { answer: (PRICE * 101n) / 100n, updatedAt: s.now - 5n });
    s.rounds.set(FEED, { answer: PRICE, updatedAt: s.now - 60n });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: {}, [MAINNET_2]: {}, [MAINNET_3]: {} }));
    await runKeeper(env(kv));
    expect(s.sent.map((t) => t.args[0])).toEqual([(PRICE * 101n) / 100n]);
    expect(stored(kv).CBBTC!.mainnetAt).toBe(Number(s.now - 5n));
  });
});

describe("the window's move bound, exact (2026-10-29 D-16)", () => {
  it('refuses a move a hair past MAX_WINDOW_MOVE_BPS, which the floored bps let through', () => {
    // 20.0005% over the window's anchor; the testnet round is right next to it.
    const mainnet: RoundData = { answer: 120_000_500n, updatedAt: 1_000n, decimals: 8 };
    const testnet: RoundData = { answer: 120_000_000n, updatedAt: 900n, decimals: 8 };
    expect(decideUpdate({ mainnet, testnet, testnetBlockTimestamp: 1_000n, anchor: 100_000_000n })).toMatchObject({ update: false });
    expect(decideUpdate({ mainnet: { ...mainnet, answer: 120_000_000n }, testnet: { ...testnet, answer: 119_000_000n }, testnetBlockTimestamp: 1_000n, anchor: 100_000_000n })).toMatchObject({ update: true });
  });
});
