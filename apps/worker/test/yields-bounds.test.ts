// GET /v1/yields caches only a yield the app would show (lead #29 of the 2026-10-24 audit): a mainnet read past 100%
// a year, or one that overflows, stands as the fallback rate for a minute instead of an hour's mainnet figure.
import { encodeAbiParameters, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetRpcFailures } from '../src/http';
import { DEFAULT_SPUSDG_APY, DEFAULT_SYRUP_APY } from '../src/keeper/config';
import { getYields } from '../src/yields';

const RAY = 10n ** 27n;
const PHASE = 2n << 64n;
const BLOCK_TS = 1_792_444_168n;
const ROUND = [{ type: 'uint80' }, { type: 'int256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint80' }] as const;
type Round = { id: bigint; answer: bigint; updatedAt: bigint };
const encodeRound = (r: Round) => encodeAbiParameters(ROUND, [r.id, r.answer, r.updatedAt, r.updatedAt, r.id]);

/** Mainnet RPCs by URL: each answers vsr(), the syrupUSDG rounds and the latest block, or '0x' with `empty` (no contract). */
function mainnet(rpcs: Record<string, { vsr?: bigint; latest?: Round; monthAgo?: Round; empty?: boolean }>) {
  const asked: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input).replace(/\/$/, '');
    asked.push(url);
    const rpc = rpcs[url];
    if (!rpc) throw new Error(`unexpected fetch ${url}`);
    const body = JSON.parse(String(init?.body));
    const one = (c: { id: number; method: string; params: [{ data: Hex }] }) => {
      if (c.method === 'eth_chainId') return { jsonrpc: '2.0', id: c.id, result: '0x1237' }; // Robinhood Chain, 4663
      if (c.method === 'eth_getBlockByNumber') {
        return { jsonrpc: '2.0', id: c.id, result: { number: '0x1', hash: `0x${'ab'.repeat(32)}`, timestamp: `0x${BLOCK_TS.toString(16)}`, transactions: [] } };
      }
      const data = c.params[0].data;
      let result: Hex = '0x';
      if (!rpc.empty) {
        if (data.startsWith('0x1e7b14d3') && rpc.vsr !== undefined) result = encodeAbiParameters([{ type: 'uint256' }], [rpc.vsr]);
        if (data.startsWith('0xfeaf968c') && rpc.latest) result = encodeRound(rpc.latest);
        if (data.startsWith('0x9a6fc8f5') && rpc.monthAgo) result = encodeRound(rpc.monthAgo);
      }
      return { jsonrpc: '2.0', id: c.id, result };
    };
    const out = Array.isArray(body) ? body.map(one) : one(body);
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
  });
  return asked;
}

const A = 'https://mainnet-a.example';
const B = 'https://mainnet-b.example';
/** 3.80% a year, and a syrupUSDG month that earned 4.98%. */
const VSR = 1_000_000_001_182_641_576_793_209_935n;
const LATEST = { id: PHASE | 130n, answer: 1_014_482_851_852_623_049n, updatedAt: 1_791_745_867n };
const MONTH_AGO = { id: PHASE | 100n, answer: 1_010_439_650_749_882_382n, updatedAt: 1_789_153_280n };

beforeEach(() => {
  clearMemoryCache();
  forgetRpcFailures();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('GET /v1/yields bounds', () => {
  it("doesn't cache a Spark rate past 100% a year, or one that overflows (null in JSON), as mainnet's", async () => {
    for (const vsr of [RAY + 3n * 10n ** 19n, 2n * RAY]) {
      clearMemoryCache();
      mainnet({ [A]: { vsr, latest: LATEST, monthAgo: MONTH_AGO } });
      const y = await getYields({ MAINNET_RPC_URL: A });
      expect(y.assets.spUSDG).toMatchObject({ apy: DEFAULT_SPUSDG_APY, source: 'fallback' });
      vi.mocked(globalThis.fetch).mockRestore();
    }
  });

  it("doesn't cache a syrupUSDG growth past 100% a year as mainnet's", async () => {
    mainnet({ [A]: { vsr: VSR, latest: { ...LATEST, answer: MONTH_AGO.answer * 2n }, monthAgo: MONTH_AGO } });
    const y = await getYields({ MAINNET_RPC_URL: A });
    expect(y.assets.syrupUSDG).toMatchObject({ apy: DEFAULT_SYRUP_APY, source: 'fallback' });
    expect(y.assets.spUSDG).toMatchObject({ apy: expect.closeTo(0.038, 6), source: 'mainnet-vault-rate' });
  });

  it('a provider on another chain (no contract at those addresses) gives no figure, only the fallback', async () => {
    mainnet({ [A]: { empty: true }, [B]: { vsr: VSR, latest: LATEST, monthAgo: MONTH_AGO } });
    const y = await getYields({ MAINNET_RPC_URL: `${A},${B}` });
    expect(y.assets.spUSDG).toMatchObject({ source: 'fallback' });
    expect(y.assets.syrupUSDG).toMatchObject({ source: 'fallback' });
  });
});
