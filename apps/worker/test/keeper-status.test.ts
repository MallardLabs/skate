import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { keeperStatus } from '../src/keeper/status';
import type { TrimsRunSummary } from '../src/types';
import { asKv, fakeKv } from './fake-kv';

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
      keeperUsdg: 100,
      reserveUsdg: 5,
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
