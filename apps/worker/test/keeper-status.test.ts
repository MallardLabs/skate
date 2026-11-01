import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { MAINNET_FEEDS } from '../src/keeper/config';
import { agedFeeds, keeperStatus } from '../src/keeper/status';
import type { KeeperFeedStatus, TrimsRunSummary } from '../src/types';
import { asKv, fakeKv } from './fake-kv';
import { acct, fakeFetch, fakeState, MAINNET, PRIMARY, testDeployment } from './keeper-fake-chain';

const RPC = 'https://rpc.invalid';

beforeEach(() => {
  clearMemoryCache();
  forgetKeeperRpcFailures();
  // Every RPC is down: the status still answers from what the keeper saved.
  vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('/v1/keeper/status', () => {
  it("shows the trims step's last run (B:L-2)", async () => {
    const kv = fakeKv();
    const trims: TrimsRunSummary = {
      startedAt: 1,
      durationMs: 2,
      counts: { trimmed: 1, short: 0, failed: 0, synced: 0 },
      actions: [{ account: '0x12345678', symbol: 'NVDA', action: 'trimmed', repaid: 10 }],
      keeperLoan: 100,
      reserveLoan: 5,
      keeperEth: 0.002,
      borrowers: 3,
      pages: { read: 1, total: 1 },
      factories: [{ version: 8, accounts: 2 }],
      skipped: [],
    };
    await kv.put('trims:summary:v1', JSON.stringify(trims));
    const status = await keeperStatus({ KEEPER: asKv(kv), TESTNET_RPC_URL: RPC, MAINNET_RPC_URL: RPC });
    expect(status.trims).toEqual(trims);
  });

  it('says null before the first trims run', async () => {
    const status = await keeperStatus({ KEEPER: asKv(fakeKv()), TESTNET_RPC_URL: RPC, MAINNET_RPC_URL: RPC });
    expect(status.trims).toBeNull();
  });

  it("shows the sequencer gate the chunk keeper keeps (B:I-6)", async () => {
    const kv = fakeKv();
    const downSince = Date.now() - 120_000;
    await kv.put('sequencer:v2', JSON.stringify({ downSince, seen: { at: downSince - 60_000, block: '1', ts: 1 } }));
    const status = await keeperStatus({ KEEPER: asKv(kv), TESTNET_RPC_URL: RPC, MAINNET_RPC_URL: RPC });
    expect(status.sequencer).toEqual({ fill: false, down: true, reason: 'sequencer down for 2 min', downSince, seenAt: downSince - 60_000 });
  });

  it("says fills are on with no outage recorded, and the v9 session as unknown when the chain can't be read", async () => {
    const status = await keeperStatus({ KEEPER: asKv(fakeKv()), TESTNET_RPC_URL: RPC, MAINNET_RPC_URL: RPC });
    expect(status.sequencer).toEqual({ fill: true, down: false });
    // The current factory is v9, which has a session; this RPC answers nothing, so it's unknown, not absent.
    expect(status.session).toEqual({ closed: null });
  });
});

describe('feeds in sync, and their ages (2026-10-29 D-21)', () => {
  it("doesn't call a feed in sync when its answer is mainnet's at other decimals", async () => {
    const s = fakeState(testDeployment());
    const TEST_FEED = acct(0xfeed);
    s.rounds.set(MAINNET_FEEDS.CBBTC!.toLowerCase(), { answer: 100n * 10n ** 8n, updatedAt: s.now - 60n, decimals: 8 });
    s.rounds.set(TEST_FEED.toLowerCase(), { answer: 100n * 10n ** 8n, updatedAt: s.now - 60n, decimals: 18 });
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {}, [MAINNET]: { chainId: 4663 } }));
    const status = await keeperStatus({ KEEPER: asKv(fakeKv()), TESTNET_RPC_URL: PRIMARY, MAINNET_RPC_URL: MAINNET, FEED_CBBTC: TEST_FEED } as never);
    const cbbtc = status.feeds.find((f) => f.feed === 'CBBTC')!;
    expect(cbbtc.mainnet?.answer).toBe(cbbtc.testnet?.answer);
    expect(cbbtc.inSync).toBe(false);
  });

  it("brings a cached read's ages to the response's time", () => {
    const read = { feed: 'CBBTC', mainnetAgeSeconds: 60, testnetAgeSeconds: 30, readAt: 1_000_000 } as KeeperFeedStatus;
    expect(agedFeeds([read], 1_075_000)[0]).toMatchObject({ mainnetAgeSeconds: 135, testnetAgeSeconds: 105 });
    expect(agedFeeds([{ ...read, mainnetAgeSeconds: null }], 1_075_000)[0]).toMatchObject({ mainnetAgeSeconds: null });
  });
});
