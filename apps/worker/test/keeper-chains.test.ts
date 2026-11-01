import { robinhoodTestnet } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { runChunks } from '../src/chunks/run';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { BASE_SEPOLIA, chainAlerts, chainStore, keeperChain, ROBINHOOD_TESTNET, type KeeperChain } from '../src/keeper/chains';
import { keeperStore } from '../src/state';
import { runTrims } from '../src/trims/run';
import { asKv, fakeKv } from './fake-kv';
import {
  acct,
  addAccount,
  addOrder,
  allowTrims,
  fakeFetch,
  fakeState,
  KEEPER,
  KEEPER_PK,
  marketOf,
  PRIMARY,
  sends,
  setPosition,
  testDeployment,
} from './keeper-fake-chain';

// The keeper's per-chain steps: Base Sepolia's trims and chunk fills keep their KEEPER KV state under its own prefix,
// sign through its own RPC, and on Base the keeper mints the mock USDC a trim needs. The fake chain answers as chain
// 46630, so these run on a chain built like Base Sepolia's pointed at it.

const lc = (a: string) => a.toLowerCase();
const A = acct(0xa1);
/** Base Sepolia's settings, on the fake chain. */
const FAKE_BASE: KeeperChain = { ...BASE_SEPOLIA, chain: robinhoodTestnet, readUrls: () => [PRIMARY], signingUrl: () => PRIMARY, signingUrls: () => [PRIMARY] };

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the chains', () => {
  it('finds each by id', () => {
    expect(keeperChain(46630)).toBe(ROBINHOOD_TESTNET);
    expect(keeperChain(84532)).toBe(BASE_SEPOLIA);
    expect(keeperChain(1)).toBeNull();
  });

  it("signs on Base Sepolia's first RPC, by default its own", () => {
    expect(BASE_SEPOLIA.signingUrl({} as never)).toBe('https://sepolia.base.org');
    expect(BASE_SEPOLIA.signingUrl({ BASE_SEPOLIA_RPC_URL: 'https://a.example, https://b.example' } as never)).toBe('https://a.example');
    expect(BASE_SEPOLIA.readUrls({} as never)).toEqual(['https://sepolia.base.org', 'https://base-sepolia.gateway.tenderly.co']);
    // Base Sepolia signs through every listed RPC in order (Base's own first); Robinhood Chain testnet through one.
    expect(BASE_SEPOLIA.signingUrls({ BASE_SEPOLIA_RPC_URL: 'https://a.example, https://b.example' } as never)).toEqual(['https://a.example', 'https://b.example']);
    expect(ROBINHOOD_TESTNET.signingUrls({ KEEPER_RPC_URL: 'https://private.example' } as never)).toEqual(['https://private.example']);
    expect(ROBINHOOD_TESTNET.signingUrl({ KEEPER_RPC_URL: 'https://private.example' } as never)).toBe('https://private.example');
  });

  it("fills on Base with KEEPER_PK, the key the mirror named, whatever KEEPER_FILL_PK is", () => {
    const fill = `0x${'22'.repeat(32)}`;
    expect(BASE_SEPOLIA.fillKey({ KEEPER_PK, KEEPER_FILL_PK: fill } as never)).toBe(KEEPER_PK);
    expect(ROBINHOOD_TESTNET.fillKey({ KEEPER_PK, KEEPER_FILL_PK: fill } as never)).toBe(fill);
  });

  it("keeps Robinhood Chain testnet's keys as they were and prefixes every other chain's", async () => {
    const kv = fakeKv();
    const store = keeperStore({ KEEPER: asKv(kv) } as never);
    await chainStore(store, ROBINHOOD_TESTNET).put('trims:summary:v1', 1);
    await chainStore(store, BASE_SEPOLIA).put('trims:summary:v1', 2);
    expect([...kv.store.keys()].sort()).toEqual(['84532:trims:summary:v1', 'trims:summary:v1']);
    expect(await chainStore(store, BASE_SEPOLIA).get('trims:summary:v1')).toBe(2);
  });

  it("names the chain in another chain's operator alerts", () => {
    const a = [{ key: 'trims:short', text: '1 trim short of USDC.' }];
    expect(chainAlerts(ROBINHOOD_TESTNET, a)).toEqual(a);
    expect(chainAlerts(BASE_SEPOLIA, a)).toEqual([{ key: 'trims:short', text: 'Base Sepolia: 1 trim short of USDC.' }]);
  });
});

describe('trims on Base Sepolia', () => {
  it('mints the USDC a trim needs, trims, and keeps its state under the chain', async () => {
    const s = fakeState(testDeployment());
    addAccount(s, A);
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 7_550n);
    allowTrims(s, 'NVDA', A);
    s.usdg.set(lc(KEEPER), 0n);
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const kv = fakeKv();
    // A reserve for a rate keeper Base doesn't have is ignored.
    const summary = await runTrims({ KEEPER_PK, TRIMS_USDG_RESERVE: '1000000', KEEPER: asKv(kv) } as never, { deployment: s.d, chain: FAKE_BASE });
    const fns = sends(s).map((t) => t.fn);
    expect(fns).toContain('mint');
    expect(fns.indexOf('mint')).toBeLessThan(fns.indexOf('preLiquidate'));
    expect(sends(s).find((t) => t.fn === 'mint')!.to).toBe(lc(s.d.usdg));
    expect(summary).toMatchObject({ counts: { trimmed: 1, short: 0 }, reserveLoan: 0 });
    expect(sends(s).filter((t) => t.fn === 'preLiquidate').map((t) => t.to)).toEqual([lc(marketOf(s, 'NVDA').preLiquidation!)]);
    const keys = [...kv.store.keys()];
    expect(keys).toContain('84532:trims:summary:v1');
    expect(keys.filter((k) => k.startsWith('trims:'))).toEqual([]);
  });

  it("on Robinhood Chain testnet a short trim stays short: nothing is minted", async () => {
    const s = fakeState(testDeployment());
    addAccount(s, A);
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 7_550n);
    allowTrims(s, 'NVDA', A);
    s.usdg.set(lc(KEEPER), 0n);
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const summary = await runTrims({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, KEEPER: asKv(fakeKv()) } as never, { deployment: s.d });
    expect(sends(s).map((t) => t.fn)).not.toContain('mint');
    expect(summary).toMatchObject({ counts: { short: 1, trimmed: 0 } });
  });
});

describe('chunk fills on Base Sepolia', () => {
  it('fill with KEEPER_PK and keep the sequencer gate and cursors under the chain', async () => {
    // A Wednesday: on a Friday evening Base's stock fills wait for the weekend (chunks/run.ts weekendFeedsStopped).
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-28T15:00:00Z'));
    const s = fakeState(testDeployment());
    s.now = BigInt(Math.floor(Date.now() / 1000));
    addAccount(s, A);
    setPosition(s, 'NVDA', A, 100n * 10n ** 18n, 4_000n);
    addOrder(s, A, 'NVDA');
    vi.stubGlobal('fetch', fakeFetch(s, { [PRIMARY]: {} }));
    const kv = fakeKv();
    const other = `0x${'22'.repeat(32)}`;
    const actions = await runChunks({ KEEPER_PK, KEEPER_FILL_PK: other, KEEPER: asKv(kv) } as never, { deployment: s.d, chain: FAKE_BASE });
    expect(actions.map((a) => a.action)).toEqual(['filled']);
    const fill = s.sent.find((t) => t.fn === 'fillChunk')!;
    expect(lc(fill.from)).toBe(lc(KEEPER));
    expect(lc(fill.from)).not.toBe(lc(privateKeyToAccount(other as `0x${string}`).address));
    const keys = [...kv.store.keys()];
    expect(keys).toContain('84532:sequencer:v2');
    expect(keys.filter((k) => k.startsWith('sequencer:') || k.startsWith('chunks:'))).toEqual([]);
  });
});
