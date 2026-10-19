import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { clearMemoryCache } from '../src/cache';
import { dueCheckpoints, LAST_BLOCK_KEY, MAX_RANGE, RETRY_KEY, RETRY_MAX_AGE_MS, scanFeeCheckpoints, type FeeChain, type FeeRetry } from '../src/fees/run';
import { keeperStore, type KeeperStore } from '../src/state';
import { asKv, fakeKv } from './fake-kv';

const ACCOUNT = '0xacc0000000000000000000000000000000000acc' as const;
const OTHER = '0xacc0000000000000000000000000000000000bbb' as const;
const WALLET = '0x1110000000000000000000000000000000000111' as const;
const TRIMMER = '0x7770000000000000000000000000000000000777' as const;
const NVDA = `0x${'11'.repeat(32)}` as const;
const MSTR = `0x${'22'.repeat(32)}` as const;

describe('fee checkpoints', () => {
  it('checkpoints a market when someone else repays the account on Morpho', () => {
    expect(dueCheckpoints([{ id: NVDA, caller: WALLET, onBehalf: ACCOUNT }], [])).toEqual([{ account: ACCOUNT, id: NVDA }]);
  });

  it("skips the account's own repayments and gentle trims", () => {
    const repays = [
      { id: NVDA, caller: ACCOUNT, onBehalf: ACCOUNT },
      { id: NVDA, caller: TRIMMER, onBehalf: ACCOUNT },
    ];
    expect(dueCheckpoints(repays, [TRIMMER])).toEqual([]);
  });

  it('checkpoints each account and market once, however many repayments landed', () => {
    const repays = [
      { id: NVDA, caller: WALLET, onBehalf: ACCOUNT },
      { id: NVDA, caller: WALLET, onBehalf: ACCOUNT.toUpperCase().replace('0X', '0x') as `0x${string}` },
      { id: MSTR, caller: WALLET, onBehalf: ACCOUNT },
      { id: NVDA, caller: WALLET, onBehalf: OTHER },
    ];
    expect(dueCheckpoints(repays, [])).toHaveLength(3);
  });
});

describe('fee run: cursor and retries', () => {
  type Repay = { block: bigint; id: Hex; caller: Address; onBehalf: Address };
  const setup = (opts: { latest?: bigint; repays?: Repay[]; failing?: Set<string> } = {}) => {
    const kv = fakeKv();
    const store = keeperStore({ KEEPER: asKv(kv) });
    const state = { latest: opts.latest ?? 100_000n, repays: opts.repays ?? [], failing: opts.failing ?? new Set<string>(), sent: [] as string[], ranges: [] as [bigint, bigint][] };
    const chain: FeeChain = {
      latestBlock: async () => state.latest,
      async repays(from, to) {
        state.ranges.push([from, to]);
        return state.repays.filter((r) => r.block >= from && r.block <= to);
      },
      trimmers: async () => [TRIMMER],
      symbolOf: (id) => (id === NVDA ? 'NVDA' : id === MSTR ? 'MSTR' : null),
      async checkpoint(account, id) {
        const key = `${account}:${id}`;
        state.sent.push(key);
        if (state.failing.has(key)) throw new Error('out of gas money');
        return `0x${'ab'.repeat(32)}`;
      },
    };
    return { kv, store, state, chain };
  };
  const retries = async (store: KeeperStore) => (await store.get<FeeRetry[]>(RETRY_KEY)) ?? [];

  it('checkpoints new repayments and stores the cursor in KV', async () => {
    const { kv, store, state, chain } = setup({ repays: [{ block: 99_990n, id: NVDA, caller: WALLET, onBehalf: ACCOUNT }] });
    const actions = await scanFeeCheckpoints(store, chain);
    expect(actions).toMatchObject([{ account: ACCOUNT, symbol: 'NVDA', action: 'checkpointed' }]);
    expect(kv.store.has(LAST_BLOCK_KEY)).toBe(true);
    expect(await store.get(LAST_BLOCK_KEY)).toBe('100000');
    expect(await retries(store)).toEqual([]);
    expect(state.ranges).toEqual([[98_800n, 100_000n]]);
  });

  it('queues a failed checkpoint before moving the cursor, retries it first, and drops it once it lands', async () => {
    const key = `${ACCOUNT}:${NVDA}`;
    const { store, state, chain } = setup({ repays: [{ block: 99_990n, id: NVDA, caller: WALLET, onBehalf: ACCOUNT }], failing: new Set([key]) });
    const first = await scanFeeCheckpoints(store, chain, { now: () => 1_000 });
    expect(first).toMatchObject([{ action: 'failed', reason: expect.stringContaining('out of gas money') }]);
    expect(await retries(store)).toEqual([{ account: ACCOUNT, id: NVDA, since: 1_000 }]);
    expect(await store.get(LAST_BLOCK_KEY)).toBe('100000');

    // Next run: a new repayment for another account, and the old pair still failing. The old pair goes first.
    state.latest = 100_600n;
    state.repays.push({ block: 100_500n, id: MSTR, caller: WALLET, onBehalf: OTHER });
    state.sent = [];
    await scanFeeCheckpoints(store, chain, { now: () => 61_000 });
    expect(state.sent).toEqual([key, `${OTHER}:${MSTR}`]);
    expect(await retries(store)).toEqual([{ account: ACCOUNT, id: NVDA, since: 1_000 }]);

    state.failing.clear();
    const third = await scanFeeCheckpoints(store, chain, { now: () => 121_000 });
    expect(third).toMatchObject([{ account: ACCOUNT, symbol: 'NVDA', action: 'checkpointed' }]);
    expect(await retries(store)).toEqual([]);
  });

  it('drops a pair that has failed for a week', async () => {
    const { store, chain } = setup({ failing: new Set([`${ACCOUNT}:${NVDA}`]) });
    await store.put(RETRY_KEY, [{ account: ACCOUNT, id: NVDA, since: 0 }]);
    const actions = await scanFeeCheckpoints(store, chain, { now: () => RETRY_MAX_AGE_MS + 1 });
    expect(actions).toMatchObject([{ action: 'dropped' }]);
    expect(await retries(store)).toEqual([]);
  });

  it('leaves the cursor where it was when queueing the failures fails', async () => {
    const { kv, store, chain } = setup({
      repays: [{ block: 99_990n, id: NVDA, caller: WALLET, onBehalf: ACCOUNT }],
      failing: new Set([`${ACCOUNT}:${NVDA}`]),
    });
    await store.put(LAST_BLOCK_KEY, '99000');
    const put = kv.put.bind(kv);
    kv.put = async (k, v, o) => {
      if (k === RETRY_KEY) throw new Error('KV down');
      return put(k, v, o);
    };
    await expect(scanFeeCheckpoints(store, chain)).rejects.toThrow('KV down');
    expect(await store.get(LAST_BLOCK_KEY)).toBe('99000');
  });

  it('writes the cursor only when a range had repayments or it trails by ten minutes', async () => {
    const { kv, store, state, chain } = setup({ latest: 100_000n });
    await store.put(LAST_BLOCK_KEY, '99000');
    kv.ops.length = 0;
    await scanFeeCheckpoints(store, chain);
    expect(kv.ops.filter((o) => o.startsWith('put'))).toEqual([]);
    // The next run scans those blocks again; with nothing in them, nothing is sent.
    state.latest = 106_000n;
    await scanFeeCheckpoints(store, chain);
    expect(state.ranges.at(-1)).toEqual([99_001n, 106_000n]);
    expect(await store.get(LAST_BLOCK_KEY)).toBe('106000');
  });

  it('walks forward from an old cursor instead of skipping blocks', async () => {
    const { store, state, chain } = setup({ latest: 200_000n });
    await store.put(LAST_BLOCK_KEY, '100000');
    await scanFeeCheckpoints(store, chain);
    expect(state.ranges).toEqual([[100_001n, 100_000n + MAX_RANGE]]);
    expect(await store.get(LAST_BLOCK_KEY)).toBe((100_000n + MAX_RANGE).toString());
  });

  it('queues what the time budget leaves for the next run', async () => {
    const { store, state, chain } = setup({
      repays: [
        { block: 99_990n, id: NVDA, caller: WALLET, onBehalf: ACCOUNT },
        { block: 99_991n, id: MSTR, caller: WALLET, onBehalf: OTHER },
      ],
    });
    let t = 0;
    await scanFeeCheckpoints(store, chain, { now: () => (t += 15_000), budgetMs: 20_000 });
    expect(state.sent).toEqual([`${ACCOUNT}:${NVDA}`]);
    expect((await retries(store)).map((r) => r.account)).toEqual([OTHER]);
  });

  it('falls back to the cache without the KEEPER binding, skipping ahead to the recent window', async () => {
    clearMemoryCache();
    const { state, chain } = setup({ latest: 200_000n });
    const store = keeperStore({});
    expect(store.durable).toBe(false);
    await store.put(LAST_BLOCK_KEY, '100000');
    await scanFeeCheckpoints(store, chain);
    expect(state.ranges).toEqual([[200_000n - MAX_RANGE, 200_000n]]);
    expect(await store.get(LAST_BLOCK_KEY)).toBe('200000');
    clearMemoryCache();
  });
});
