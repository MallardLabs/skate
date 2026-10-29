import { describe, expect, it, vi, afterEach } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { readHeads, SEQUENCER_KEY, sequencerGate, type SequencerState } from '../src/chunks/sequencer';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { keeperStore } from '../src/state';
import { asKv, fakeKv } from './fake-kv';
import { fakeFetch, fakeState, HEAD, NOW, PRIMARY, testDeployment, THIRD } from './keeper-fake-chain';

// 2026-10-24 audit, lead 22: the gate takes the newest head across RPCs (so one that lags can't stop fills), but took a
// head from the future as that newest too: one RPC's timestamp ahead of the clock started the hour's grace, or ended a
// recorded outage. The cases are the audit's.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearMemoryCache();
  forgetKeeperRpcFailures();
});

const T = 1_791_780_000_000;
const S = T / 1000;

function seeded(state: SequencerState) {
  const kv = fakeKv(() => T);
  kv.store.set(SEQUENCER_KEY, { value: JSON.stringify(state) });
  const store = keeperStore({ KEEPER: asKv(kv) });
  return { store, state: () => JSON.parse(kv.store.get(SEQUENCER_KEY)!.value) as SequencerState };
}

describe('a head ahead of the clock (2026-10-24 lead 22)', () => {
  it("doesn't start the grace when its blocks don't cover the time it claims (case A)", async () => {
    const { store, state } = seeded({ seen: { at: T - 60_000, block: '1000000', ts: S - 60 }, rate: 6 });
    const heads = [
      { number: 1_000_360n, timestamp: S - 1 },
      { number: 1_000_000n, timestamp: S + 301 },
    ];
    expect(await sequencerGate(store, heads, T)).toEqual({ fill: true, down: false });
    expect(state().resumedAt).toBeUndefined();
    expect(state().seen).toEqual({ at: T, block: '1000360', ts: S - 1 });
  });

  it('a timestamp in milliseconds keeps nothing held (case B)', async () => {
    const { store, state } = seeded({ seen: { at: T - 60_000, block: '1000000', ts: S - 60 }, rate: 6 });
    for (let i = 0; i < 3; i++) {
      const u = S - 1 + 60 * i;
      const n = 1_000_360n + 360n * BigInt(i);
      expect(await sequencerGate(store, [{ number: n, timestamp: u }, { number: n, timestamp: u * 1000 }], T + 60_000 * i)).toEqual({ fill: true, down: false });
    }
    expect(state().resumedAt).toBeUndefined();
  });

  it("doesn't end an outage every other RPC still shows (case C)", async () => {
    const { store, state } = seeded({ downSince: T - 600_000, seen: { at: T - 60_000, block: '1000000', ts: S - 400 }, rate: 6 });
    const heads = [
      { number: 1_000_000n, timestamp: S - 400 },
      { number: 1_000_001n, timestamp: S + 301 },
    ];
    expect(await sequencerGate(store, heads, T)).toMatchObject({ fill: false, down: true });
    expect(state()).toMatchObject({ downSince: T - 600_000 });
    expect(state().resumedAt).toBeUndefined();
  });

  it('still takes the newest of heads behind the clock (case D)', async () => {
    const store = keeperStore({ KEEPER: asKv(fakeKv(() => T)) });
    expect(await sequencerGate(store, [{ number: 1n, timestamp: S - 900 }, { number: 2n, timestamp: S - 2 }], T)).toEqual({ fill: true, down: false });
  });

  it('holds fills when every head is ahead of the clock', async () => {
    const store = keeperStore({ KEEPER: asKv(fakeKv(() => T)) });
    expect(await sequencerGate(store, [{ number: 1n, timestamp: S + 600 }], T)).toMatchObject({ fill: false, down: false });
  });
});

describe('heads from an RPC on another chain (2026-10-24 lead 22)', () => {
  it('are left out', async () => {
    const s = fakeState(testDeployment());
    const inner = fakeFetch(s, { [PRIMARY]: {}, [THIRD]: { blockTimestamp: NOW + 30n } });
    // THIRD answers as Base mainnet (8453), with its own head.
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const res = await inner(input, init);
      const url = String(input).replace(/\/$/, '');
      fetched.push(url);
      if (url !== THIRD) return res;
      const body = JSON.parse(String(init?.body));
      const asks = (Array.isArray(body) ? body : [body]) as { id: number; method: string }[];
      const chainIds = new Set(asks.filter((b) => b.method === 'eth_chainId').map((b) => b.id));
      type Answer = { id: number; result?: unknown };
      const out = (await res.json()) as Answer | Answer[];
      const patch = (r: Answer) => (chainIds.has(r.id) ? { ...r, result: '0x2105' } : r);
      return new Response(JSON.stringify(Array.isArray(out) ? out.map(patch) : patch(out)), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const heads = await readHeads({ TESTNET_RPC_URL: `${PRIMARY},${THIRD}` } as never);
    expect(heads).toEqual([{ number: HEAD, timestamp: Number(NOW) }]);
    // The chain id rides in the block's request: no subrequest more.
    expect(fetched.sort()).toEqual([PRIMARY, THIRD]);
  });
});
