// The Base mirror signs mainnet's values only where two Base RPCs agree (lead #28 of the 2026-10-24 audit, the mirror's
// variant), reading the values that move every block at one block on both, so two honest RPCs a few blocks apart
// still agree. A value they don't agree on is skipped and logged; the rest of the run goes on.
import { accrue, deployments, mirrorRouterAbi, morphoAbi, oracleAbi, type SkateDeployment } from '@skate/sdk';
import {
  decodeFunctionData,
  encodeFunctionResult,
  keccak256,
  multicall3Abi,
  numberToHex,
  parseAbi,
  parseTransaction,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMemoryCache } from '../src/cache';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { BASE_USDC, runMirrorQuotes } from '../src/mirror/quotes';
import { runMirror } from '../src/mirror/run';
import { KEEPER, KEEPER_PK } from './keeper-fake-chain';

const lc = (a: string) => a.toLowerCase();
const MP = '(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)';
const MARKET = '(uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)';
const ABI = [
  ...parseAbi([
    'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
    'function setAnswer(int256 answer, uint256 publishedAt)',
    'function decimals() view returns (uint8)',
    `function borrowRateView(${MP} marketParams, ${MARKET} market) view returns (uint256)`,
    'function rateOf(bytes32 id) view returns (uint256)',
    'function MAX_RATE() view returns (uint256)',
    `function setRates(${MP}[] mps, uint256[] rates)`,
    `function borrow(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)`,
    'function multiplier() view returns (uint256)',
    'function updateMultiplier(uint256 newMultiplier)',
    'function mint(address to, uint256 amount)',
    'function approve(address spender, uint256 amount) returns (bool)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function balanceOf(address account) view returns (uint256)',
    'function misaligned() view returns (uint256[])',
    'function alignAll()',
  ]),
  ...morphoAbi,
  ...oracleAbi,
  ...mirrorRouterAbi.filter((x) => x.type === 'function' && (x.name === 'quoteOf' || x.name === 'setQuotes')),
] as Abi;

const MAINNET_IRM = '0x00000000000000000000000000000000000001a0' as Address;
const NOW = BigInt(Math.floor(Date.now() / 1000));
const H0 = 50_000_000n;
const USDC = 10n ** 6n;
/** About 5% a year, per second (1e18). */
const RATE = 1_585_489_599n;
const SEPOLIA = 'https://sepolia.rpc.invalid';
const A = 'https://base-a.rpc.invalid';
const B = 'https://base-b.rpc.invalid';
const C = 'https://base-c.rpc.invalid';

/** The Base Sepolia mirror with two of its markets: a B20 stock (AAPLc) and one that isn't (deSPXA). */
function mirror(): SkateDeployment {
  const d = deployments[84532]!;
  return { ...d, markets: d.markets.filter((m) => m.symbol === 'AAPLc' || m.symbol === 'deSPXA') };
}

type Liar = (fn: string, to: string, args: readonly unknown[]) => unknown;
interface Rpc {
  head: bigint;
  down?: boolean;
  liar?: Liar;
}

/**
 * Base mainnet as every honest RPC sees it at block `b`: rounds and multipliers fixed, a market's borrow and its rate up
 * a little every block (as interest and trades move them), so two RPCs at different heights read different totals.
 */
function mainnetAnswer(d: SkateDeployment, fn: string, to: string, args: readonly unknown[], b: bigint): unknown {
  const m = d.markets.find((x) => lc(x.mirror!.feed) === lc(to) || lc(x.mirror!.token) === lc(to) || lc(x.mirror!.marketId) === lc(String(args[0] ?? '')));
  switch (fn) {
    case 'latestRoundData':
      if (lc(to) === lc(d.mirror!.loanFeed)) return [1n, 100_000_000n, NOW - 60n, NOW - 60n, 1n];
      return [1n, m!.symbol === 'AAPLc' ? 230n * 10n ** 8n : 105n * 10n ** 8n, NOW - 30n, NOW - 30n, 1n];
    case 'decimals':
      // Feeds 8; tokens as the mirror's: USDC 6, each stock as its testnet token.
      if (lc(to) === lc(BASE_USDC)) return 6;
      return m && lc(to) === lc(m.mirror!.token) ? m.collateral.decimals : 8;
    case 'idToMarketParams':
      return [d.markets[0]!.loan.address, m!.mirror!.token, m!.params.oracle, MAINNET_IRM, m!.params.lltv];
    case 'market':
      return [10_000_000n * USDC, 10_000_000n * USDC * USDC, 6_000_000n * USDC + (b - H0), 6_000_000n * USDC * USDC, NOW, 0n];
    case 'borrowRateView':
      return RATE + (b - H0);
    case 'multiplier':
      return 10n ** 18n;
    case 'balanceOf':
      return 10n ** 24n;
    default:
      throw new Error(`fake mainnet: unexpected ${fn}`);
  }
}

interface Sent {
  fn: string;
  to: string;
  args: readonly unknown[];
}

/** The Base Sepolia mirror one step behind mainnet: older feed rounds, half mainnet's rates, the keeper's position in step. */
function testnetAnswer(d: SkateDeployment, fn: string, to: string, args: readonly unknown[]): unknown {
  const m = d.markets.find((x) => lc(x.collateral.feed) === lc(to) || lc(x.collateral.address) === lc(to) || lc(x.params.oracle) === lc(to) || lc(x.id) === lc(String(args[0] ?? '')));
  switch (fn) {
    case 'latestRoundData':
      return [1n, lc(to) === lc(d.markets[0]!.loan.feed) ? 100_000_000n : m!.symbol === 'AAPLc' ? 229n * 10n ** 8n : 105n * 10n ** 8n, NOW - 600n, NOW - 600n, 1n];
    case 'decimals': {
      // Feeds 8; each token its own, as the deployment records them.
      const token = d.markets.find((x) => lc(x.collateral.address) === lc(to))?.collateral ?? (lc(to) === lc(d.markets[0]!.loan.address) ? d.markets[0]!.loan : null);
      return token ? token.decimals : 8;
    }
    case 'balanceOf':
      return 10n ** 30n;
    case 'allowance':
      return 2n ** 255n;
    case 'MAX_RATE':
      return 10n ** 12n;
    case 'market':
      return [10_000_000n * USDC, 10_000_000n * USDC * USDC, 6_000_000n * USDC, 6_000_000n * USDC * USDC, NOW, 0n];
    case 'position':
      return [10_000_000n * USDC * USDC, 6_000_000n * USDC * USDC, 10n ** 30n];
    case 'rateOf':
      return RATE / 2n;
    case 'price':
      return 10n ** 36n;
    case 'multiplier':
      return 10n ** 18n;
    case 'misaligned':
      return [];
    case 'quoteOf': {
      // AAPLc's quote is due; deSPXA's was just set.
      const c = d.markets.find((x) => lc(x.collateral.address) === lc(String(args[0])))!;
      return { mid: 10n ** 36n, buySpread: 1n, sellSpread: 1n, buySlope: 1n, sellSlope: 1n, updatedAt: c.symbol === 'AAPLc' ? NOW - 3_600n : NOW };
    }
    default:
      throw new Error(`fake testnet: unexpected ${fn}`);
  }
}

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

/**
 * A fetch over Base mainnet RPCs (`rpcs`) and the Base Sepolia one, keeping every mainnet eth_call's block and every send.
 * `testnetReverts`: Base Sepolia calls that revert; `testnetLiar`: Base Sepolia answers other than testnetAnswer's;
 * `testnetTime`: the Base Sepolia block's timestamp.
 */
function chains(
  d: SkateDeployment,
  rpcs: Record<string, Rpc>,
  testnetReverts: (fn: string, to: string) => boolean = () => false,
  testnetLiar?: Liar,
  testnetTime: bigint = NOW,
) {
  const sent: Sent[] = [];
  const mainnetCalls: { url: string; fn: string; block: string }[] = [];
  const requests: Record<string, number> = {};
  let nonce = 0;

  const call = (url: string, to: string, data: Hex, block: string): Hex => {
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    const a = (args ?? []) as readonly unknown[];
    const item = ABI.filter((x) => x.type === 'function' && x.name === functionName);
    const r = (value: unknown) => encodeFunctionResult({ abi: item, functionName, result: value } as never);
    if (url === SEPOLIA) {
      if (testnetReverts(functionName, lc(to))) throw new Error('execution reverted');
      const lie = testnetLiar?.(functionName, lc(to), a);
      return r(lie !== undefined ? lie : testnetAnswer(d, functionName, to, a));
    }
    const rpc = rpcs[url]!;
    const b = block === 'latest' ? rpc.head : BigInt(block);
    if (b > rpc.head) throw Object.assign(new Error('header not found'), { rpc: -32000 });
    mainnetCalls.push({ url, fn: functionName, block: block === 'latest' ? 'latest' : String(b) });
    const lie = rpc.liar?.(functionName, lc(to), a);
    return r(lie !== undefined ? lie : mainnetAnswer(d, functionName, to, a, b));
  };

  const rpc = (url: string, method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'eth_blockNumber':
        return numberToHex(url === SEPOLIA ? 1_000n : rpcs[url]!.head);
      case 'eth_getBlockByNumber':
        return { number: '0x3e8', hash: keccak256(toHex('b')), parentHash: keccak256(toHex('p')), timestamp: numberToHex(url === SEPOLIA ? testnetTime : NOW), baseFeePerGas: '0x989680', gasLimit: '0x4000000', gasUsed: '0x0', transactions: [], logsBloom: `0x${'00'.repeat(256)}`, miner: KEEPER, difficulty: '0x0', extraData: '0x', nonce: '0x0000000000000000', sha3Uncles: keccak256(toHex('u')), size: '0x1', stateRoot: keccak256(toHex('s')), transactionsRoot: keccak256(toHex('t')), receiptsRoot: keccak256(toHex('r')), uncles: [], mixHash: keccak256(toHex('m')) };
      case 'eth_maxPriorityFeePerGas':
        return '0x0';
      case 'eth_getTransactionCount':
        return numberToHex(nonce);
      case 'eth_estimateGas':
        return numberToHex(100_000n);
      case 'eth_sendRawTransaction': {
        const tx = parseTransaction(params[0] as Hex);
        const { functionName, args } = decodeFunctionData({ abi: ABI, data: tx.data! });
        sent.push({ fn: functionName, to: lc(tx.to!), args: args ?? [] });
        nonce++;
        return keccak256(params[0] as Hex);
      }
      case 'eth_getTransactionReceipt':
        return { transactionHash: params[0], blockNumber: '0x3e8', blockHash: keccak256(toHex('b')), transactionIndex: '0x0', from: KEEPER, to: KEEPER, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', contractAddress: null, logs: [], logsBloom: `0x${'00'.repeat(256)}`, status: '0x1', type: '0x2' };
      case 'eth_call': {
        const [{ to, data }, block] = params as [{ to: string; data: Hex }, string | undefined];
        const tag = block ?? 'latest';
        if (lc(to) === MULTICALL3) {
          const { args } = decodeFunctionData({ abi: multicall3Abi, data });
          const results = (args![0] as readonly { target: string; callData: Hex }[]).map((c) => {
            try {
              return { success: true, returnData: call(url, c.target, c.callData, tag) };
            } catch (e) {
              if ((e as { rpc?: number }).rpc) throw e;
              return { success: false, returnData: '0x' as Hex };
            }
          });
          return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
        }
        return call(url, to, data, tag);
      }
      default:
        throw new Error(`fake chains: unexpected ${method}`);
    }
  };

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).replace(/\/$/, '');
    if (url !== SEPOLIA && !rpcs[url]) throw new Error(`unexpected fetch ${url}`);
    requests[url] = (requests[url] ?? 0) + 1;
    if (rpcs[url]?.down) return new Response('Service Unavailable', { status: 503 });
    const body = JSON.parse(String(init?.body));
    const one = (b: { id: number; method: string; params: unknown[] }) => {
      try {
        return { jsonrpc: '2.0', id: b.id, result: rpc(url, b.method, b.params) };
      } catch (e) {
        const code = (e as { rpc?: number }).rpc;
        if (code) return { jsonrpc: '2.0', id: b.id, error: { code, message: (e as Error).message } };
        throw e;
      }
    };
    const out = Array.isArray(body) ? body.map(one) : one(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, sent, mainnetCalls, requests };
}

const env = (urls: string[]) => ({ KEEPER_PK, BASE_RPC_URL: urls.join(','), BASE_SEPOLIA_RPC_URL: SEPOLIA });
const feedsSet = (sent: Sent[]) => sent.filter((t) => t.fn === 'setAnswer').map((t) => t.to);
const ratesSet = (sent: Sent[]) => sent.filter((t) => t.fn === 'setRates').map((t) => ({ markets: (t.args[0] as { collateralToken: string }[]).map((p) => lc(p.collateralToken)), rates: t.args[1] }));

beforeEach(() => {
  forgetKeeperRpcFailures();
  clearMemoryCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the mainnet values the Base mirror copies', () => {
  const d = mirror();
  const [aapl, despxa] = [d.markets.find((m) => m.symbol === 'AAPLc')!, d.markets.find((m) => m.symbol === 'deSPXA')!];

  it("copies nothing one mainnet RPC says and the other doesn't, and the rest as usual", async () => {
    // A says AAPLc is 10% higher, deSPXA's rate is double, and AAPLc's B20 multiplier is 2.
    const liar: Liar = (fn, to, args) => {
      if (fn === 'latestRoundData' && to === lc(aapl.mirror!.feed)) return [1n, 253n * 10n ** 8n, NOW - 30n, NOW - 30n, 1n];
      if (fn === 'borrowRateView' && lc((args[0] as { collateralToken: string }).collateralToken) === lc(despxa.mirror!.token)) return RATE * 2n;
      if (fn === 'multiplier' && to === lc(aapl.mirror!.token)) return 2n * 10n ** 18n;
      return undefined;
    };
    const f = chains(d, { [A]: { head: H0, liar }, [B]: { head: H0 } });
    vi.stubGlobal('fetch', f.fetch);
    const summary = await runMirror(env([A, B]), d);
    // The loan feed and deSPXA's, which both read alike, are copied; AAPLc's isn't.
    expect(feedsSet(f.sent).sort()).toEqual([lc(d.markets[0]!.loan.feed), lc(despxa.collateral.feed)].sort());
    // Only AAPLc's rate, which both read alike.
    expect(ratesSet(f.sent)).toEqual([{ markets: [lc(aapl.collateral.address)], rates: [expect.any(BigInt)] }]);
    expect(f.sent.filter((t) => t.fn === 'updateMultiplier')).toEqual([]);
    expect(summary.error).toBeUndefined();
    expect(summary.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ market: 'AAPLc', action: 'feed', error: expect.stringContaining('disagree') }),
        expect.objectContaining({ market: 'deSPXA', action: 'rate', error: expect.stringContaining('disagree') }),
        expect.objectContaining({ market: 'AAPLc', action: 'multiplier', error: expect.stringContaining('disagree') }),
      ]),
    );
  });

  it('copies nothing from one mainnet RPC alone when another is configured but down', async () => {
    const f = chains(d, { [A]: { head: H0 }, [B]: { head: H0, down: true } });
    vi.stubGlobal('fetch', f.fetch);
    const summary = await runMirror(env([A, B]), d);
    expect(f.sent.filter((t) => ['setAnswer', 'setRates', 'updateMultiplier', 'supply', 'borrow', 'repay', 'withdraw'].includes(t.fn))).toEqual([]);
    expect(summary.error).toBeUndefined();
    expect(summary.actions).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'feed', error: expect.stringContaining('1 of 2 mainnet RPCs answered') })]));
  });

  it('reads two honest RPCs a few blocks apart at one block, so they agree', async () => {
    const f = chains(d, { [A]: { head: H0 + 5n }, [B]: { head: H0 } });
    vi.stubGlobal('fetch', f.fetch);
    await runMirror(env([A, B]), d);
    expect(feedsSet(f.sent)).toHaveLength(3);
    const [set] = ratesSet(f.sent);
    expect(set!.markets.sort()).toEqual([lc(aapl.collateral.address), lc(despxa.collateral.address)].sort());
    // Both RPCs read the moving values at the same block, at or under the lower head.
    const blocks = new Set(f.mainnetCalls.filter((c) => c.fn === 'market' || c.fn === 'borrowRateView').map((c) => c.block));
    expect(blocks.size).toBe(1);
    expect(BigInt([...blocks][0]!)).toBeLessThanOrEqual(H0);
    expect(new Set(f.mainnetCalls.filter((c) => c.fn === 'market').map((c) => c.url))).toEqual(new Set([A, B]));
  });

  it('leaves out an RPC far behind the others, and copies what the fresh two agree on', async () => {
    const f = chains(d, { [A]: { head: H0 }, [B]: { head: H0 - 1_000n }, [C]: { head: H0 + 1n } });
    vi.stubGlobal('fetch', f.fetch);
    await runMirror(env([A, B, C]), d);
    expect(ratesSet(f.sent)).toHaveLength(1);
    expect(f.mainnetCalls.filter((c) => c.url === B && c.fn === 'market')).toEqual([]);
  });

  it("copies the other markets when one market's testnet read fails (2026-10-29 final T-1)", async () => {
    // AAPLc's testnet oracle reverts; deSPXA's reads are fine.
    const f = chains(d, { [A]: { head: H0 }, [B]: { head: H0 } }, (fn, to) => fn === 'price' && to === lc(aapl.params.oracle));
    vi.stubGlobal('fetch', f.fetch);
    const summary = await runMirror(env([A, B]), d);
    expect(summary.error).toBeUndefined();
    expect(feedsSet(f.sent).sort()).toEqual([lc(d.markets[0]!.loan.feed), lc(despxa.collateral.feed)].sort());
    expect(ratesSet(f.sent)).toEqual([{ markets: [lc(despxa.collateral.address)], rates: [expect.any(BigInt)] }]);
    expect(summary.actions).toContainEqual(expect.objectContaining({ market: 'AAPLc', action: 'read', error: expect.stringContaining('testnet') }));
    expect(f.sent.some((t) => t.to === lc(aapl.collateral.feed) || t.to === lc(aapl.collateral.address))).toBe(false);
  });

  it('takes the one reader when only one is configured', async () => {
    const f = chains(d, { [A]: { head: H0 } });
    vi.stubGlobal('fetch', f.fetch);
    await runMirror(env([A]), d);
    expect(feedsSet(f.sent)).toHaveLength(3);
    expect(ratesSet(f.sent)).toHaveLength(1);
  });

  it("copies no round into a feed whose decimals aren't mainnet's, and says so (2026-10-29 T-04)", async () => {
    // Both mainnet RPCs agree AAPLc's feed has 18 decimals; the mock feed has 8.
    const eighteen: Liar = (fn, to) => (fn === 'decimals' && to === lc(aapl.mirror!.feed) ? 18 : undefined);
    const f = chains(d, { [A]: { head: H0, liar: eighteen }, [B]: { head: H0, liar: eighteen } });
    vi.stubGlobal('fetch', f.fetch);
    const summary = await runMirror(env([A, B]), d);
    expect(feedsSet(f.sent).sort()).toEqual([lc(d.markets[0]!.loan.feed), lc(despxa.collateral.feed)].sort());
    expect(summary.actions).toContainEqual({ market: 'AAPLc', action: 'feed', error: 'decimals mismatch (mainnet 18, testnet 8)' });
  });

  it("asks the aggregator nothing for a token whose decimals aren't mainnet's: the oracle price instead (2026-10-29 T-04)", async () => {
    // Both mainnet RPCs agree AAPLc has 18 decimals there; the testnet token, which sizes Velora's quotes, has 8.
    const eighteen: Liar = (fn, to) => (fn === 'decimals' && to === lc(aapl.mirror!.token) ? 18 : undefined);
    const f = chains(d, { [A]: { head: H0, liar: eighteen }, [B]: { head: H0, liar: eighteen } });
    vi.stubGlobal('fetch', f.fetch);
    const velora: string[] = [];
    const fetchFn = (async (url: string) => (velora.push(url), Response.json({ priceRoute: { destAmount: '1' } }))) as typeof fetch;
    const actions = await runMirrorQuotes(env([A, B]), d, { fetchFn });
    expect(velora).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ market: 'AAPLc', action: 'quote', detail: 'decimals mismatch (mainnet 18, testnet 8): oracle price' })]);
    const [set] = f.sent.filter((t) => t.fn === 'setQuotes');
    expect((set!.args[1] as { mid: bigint }[])[0]!.mid).toBe(10n ** 36n);
  });

  it("checks the testnet tokens' own decimals, not the deployment's record of them (2026-10-29 final D-07)", async () => {
    // Mainnet and the deployment agree (AAPLc 8, USDC 6), but the testnet token itself answers otherwise.
    for (const [token, testnet, mainnet] of [
      [aapl.collateral.address, 18, 8],
      [d.markets[0]!.loan.address, 18, 6],
    ] as const) {
      const f = chains(d, { [A]: { head: H0 }, [B]: { head: H0 } }, undefined, (fn, to) => (fn === 'decimals' && to === lc(token) ? testnet : undefined));
      vi.stubGlobal('fetch', f.fetch);
      const velora: string[] = [];
      const fetchFn = (async (url: string) => (velora.push(url), Response.json({ priceRoute: { destAmount: '1' } }))) as typeof fetch;
      const actions = await runMirrorQuotes(env([A, B]), d, { fetchFn });
      expect(velora).toEqual([]);
      expect(actions).toEqual([expect.objectContaining({ market: 'AAPLc', action: 'quote', detail: `decimals mismatch (mainnet ${mainnet}, testnet ${testnet}): oracle price` })]);
    }
  });

  it("sizes the keeper's position from mainnet's totals accrued to the testnet block's time, not the worker clock (2026-10-29 D-09)", async () => {
    // The testnet block a year past the worker clock: a year of interest on mainnet's borrow is far past the tolerance.
    const T = NOW + 365n * 86_400n;
    const f = chains(d, { [A]: { head: H0 }, [B]: { head: H0 } }, undefined, undefined, T);
    vi.stubGlobal('fetch', f.fetch);
    const summary = await runMirror(env([A, B]), d);
    expect(summary.error).toBeUndefined();
    const at = BigInt(f.mainnetCalls.find((c) => c.fn === 'market')!.block);
    const [s, ss, b, bs, last, fee] = mainnetAnswer(d, 'market', aapl.mirror!.marketId, [aapl.mirror!.marketId], at) as bigint[];
    const mainnet = accrue({ totalSupplyAssets: s!, totalSupplyShares: ss!, totalBorrowAssets: b!, totalBorrowShares: bs!, lastUpdate: last!, fee: fee! }, mainnetAnswer(d, 'borrowRateView', MAINNET_IRM, [], at) as bigint, T);
    const [ts, tss, tb, tbs, tlast, tfee] = testnetAnswer(d, 'market', aapl.id, [aapl.id]) as bigint[];
    const testnet = accrue({ totalSupplyAssets: ts!, totalSupplyShares: tss!, totalBorrowAssets: tb!, totalBorrowShares: tbs!, lastUpdate: tlast!, fee: tfee! }, RATE / 2n, T);
    // The keeper holds every testnet share, so it supplies and borrows mainnet's accrued totals less the testnet's.
    const forAapl = (fn: string) => f.sent.find((t) => t.fn === fn && lc((t.args[0] as { collateralToken: string }).collateralToken) === lc(aapl.collateral.address));
    expect(forAapl('supply')?.args[1]).toBe(mainnet.totalSupplyAssets - testnet.totalSupplyAssets);
    expect(forAapl('borrow')?.args[1]).toBe(mainnet.totalBorrowAssets - testnet.totalBorrowAssets);
  });

  it('asks each mainnet RPC a few times a run', async () => {
    const f = chains(d, { [A]: { head: H0 }, [B]: { head: H0 }, [C]: { head: H0 } });
    vi.stubGlobal('fetch', f.fetch);
    await runMirror(env([A, B, C]), d);
    for (const url of [A, B, C]) expect(f.requests[url] ?? 0).toBeGreaterThan(0);
    for (const url of [A, B, C]) expect(f.requests[url]).toBeLessThanOrEqual(3);
  });
});

