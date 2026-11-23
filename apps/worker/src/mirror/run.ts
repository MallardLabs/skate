// The mirror keeper: every minute, copies Base mainnet's Morpho stock markets onto their Base Sepolia mirror
// (contracts/script/BaseMirror.sol): feed rounds, the borrow rate (SkateMirrorIrm), the supplied and borrowed USDC
// (from the keeper's own position, net of testers'), each B20 stock's multiplier, and the pools back to the oracle.
// It signs on its own chain, so it runs beside the Robinhood keeper chain, under a lease of its own.
import { deployments, marketKey, morphoAbi, oracleAbi, accrue, toAssetsDown, toAssetsUp, ORACLE_PRICE_SCALE, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import { createPublicClient, encodeFunctionData, maxUint256, parseAbi, type Address, type Hex, type PrivateKeyAccount, type PublicClient } from 'viem';
import { base } from 'viem/chains';
import { cacheGet, cachePut } from '../cache';
import type { Env } from '../env';
import { runChunks } from '../chunks/run';
import { agreedValue, keeperTransport, rpcList, shortError } from '../keeper/chain';
import { BASE_SEPOLIA, chainSigningSender, keeperChain } from '../keeper/chains';
import { runTrims } from '../trims/run';
import { DEFAULT_BASE_RPC, DEFAULT_BASE_SEPOLIA_RPC } from '../keeper/config';
import { CHAIN_DEADLINE_MS, step, takeLease, type Lease } from '../keeper/schedule';
import { keeperAccount, normalizePrivateKey } from '../keeper/run';
import { receiptWait, type Sender } from '../keeper/send';
import { keeperStore } from '../state';
import type { MirrorAction, MirrorRunSummary } from '../types';
import { decideFeed, decidePosition, rateDiffers, type Round } from './decide';
import { runMirrorQuotes } from './quotes';

export { DEFAULT_BASE_RPC, DEFAULT_BASE_SEPOLIA_RPC } from '../keeper/config';
const LEASE_KEY = 'mirror:lease:v1';
const LAST_RUN_KEY = 'mirror:lastRun:v1';
const RECEIPT_TIMEOUT_MS = 20_000;

const FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function setAnswer(int256 answer, uint256 publishedAt)',
  'function decimals() view returns (uint8)',
]);
const MP = '(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)';
const MARKET = '(uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)';
const MIRROR_ABI = parseAbi([
  `function borrowRateView(${MP} marketParams, ${MARKET} market) view returns (uint256)`,
  'function rateOf(bytes32 id) view returns (uint256)',
  'function MAX_RATE() view returns (uint256)',
  `function setRates(${MP}[] mps, uint256[] rates)`,
  `function borrow(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)`,
  `function supplyCollateral(${MP} marketParams, uint256 assets, address onBehalf, bytes data)`,
  'function multiplier() view returns (uint256)',
  'function updateMultiplier(uint256 newMultiplier)',
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function misaligned() view returns (uint256[])',
  'function alignAll()',
]);

export type { MirrorAction, MirrorRunSummary } from '../types';

/** Base Sepolia deployments that mirror a mainnet (BaseMirror.sol), from @skate/sdk. */
export function mirrorDeployments(): SkateDeployment[] {
  return Object.values(deployments).filter((d) => d.irmKind === 'mirror' && !!d.mirror);
}

export async function getLastMirrorRun(): Promise<MirrorRunSummary | null> {
  return cacheGet<MirrorRunSummary>(LAST_RUN_KEY);
}

/** The minute's mirror chain, under its own lease: one run per mirror deployment, ending by the deadline. */
export async function runMirrorChain(env: Env): Promise<void> {
  if (mirrorDeployments().length === 0) return;
  const store = keeperStore(env);
  let lease: Lease | null = null;
  try {
    lease = await takeLease(store, crypto.randomUUID(), Date.now(), LEASE_KEY);
    if (!lease) {
      console.warn('[mirror] skipped: the last run still holds the lease');
      return;
    }
  } catch (err) {
    console.error('[mirror] lease unreadable, running without it:', shortError(err));
  }
  const deadline = Date.now() + CHAIN_DEADLINE_MS;
  try {
    for (const d of mirrorDeployments()) {
      await step('mirror', () => runMirror(env, d, { deadline }), deadline);
      // The mirror router's quotes, from mainnet's aggregator, every few minutes.
      await step(`quotes ${d.chainId}`, () => runMirrorQuotes(env, d, { deadline }), deadline);
      // Then the mirror's own skate9 keeping, as the keeper chain does on Robinhood Chain testnet: gentle trims first,
      // then chunk fills once the pools are back at the oracle. The alerts run there covers this chain too.
      const chain = keeperChain(d.chainId);
      if (!chain) continue;
      await step(`trims ${chain.id}`, () => runTrims(env, { chain, deployment: d, deadline }), deadline);
      await step(`chunks ${chain.id}`, () => runChunks(env, { chain, deployment: d, deadline }), deadline);
    }
  } finally {
    await lease?.release().catch((err) => console.error('[mirror] lease not released:', shortError(err)));
  }
}

/** Mainnet's side of one market, each part as the mainnet RPCs agree on it, or an Error saying why they don't. */
interface MainnetMarket {
  round: Round | Error;
  /** Supply and borrow accrued to now, and the borrow rate, all read at one block. */
  totals: Totals | Error;
  /** A B20 stock's multiplier; null for any other token. */
  multiplier: bigint | Error | null;
}

interface Totals {
  supply: bigint;
  borrow: bigint;
  rate: bigint;
}

/** One mainnet RPC's reads at the shared block; undefined where a read failed. */
interface MainnetView {
  loanRound?: Round;
  markets: Map<string, { round?: Round; totals?: Totals; multiplier?: bigint }>;
}

/** Each mainnet market's params never change: read once per isolate, where the mainnet RPCs agree on them. */
const mainnetParams = new Map<string, readonly [Address, Address, Address, Address, bigint]>();

/**
 * A mainnet RPC further than this under the freshest head (a minute of Base's blocks) is left out: its old state
 * neither holds the others back nor gets copied.
 */
const MAINNET_LAG_BLOCKS = 30n;
/** The shared block sits this far under the heads, so every node behind a load-balanced RPC has it. */
const MAINNET_MARGIN_BLOCKS = 2n;

const roundKey = (r: Round) => `${r.answer}:${r.updatedAt}:${r.decimals}`;
const totalsKey = (t: Totals) => `${t.supply}:${t.borrow}:${t.rate}`;

/**
 * Mainnet's side of every market, with the feed copy's bar: each of `urls` is read on its own, all at one block they
 * have (under the lower of the two freshest heads), and a value counts only where two of them read it alike (one when
 * only one is configured; keeper/chain.ts agreedValue). Read at one block, two honest RPCs a few blocks apart agree on
 * what moves every block (totals, rates) as on what doesn't. Each RPC gets about three requests a run. Never throws:
 * a value they don't agree on is an Error in its place, and the run copies the rest.
 */
async function readMainnet(urls: readonly string[], d: SkateDeployment, now: bigint): Promise<{ markets: Map<string, MainnetMarket>; loanRound: Round | Error }> {
  const clients = urls.map((url) => createPublicClient({ chain: base, transport: keeperTransport([url], true) }) as PublicClient);
  const ms = d.markets.filter((m) => m.mirror);
  const [settled, paramErrors] = await Promise.all([Promise.allSettled(clients.map((c) => c.getBlockNumber())), readParams(clients, ms, d.mirror!.morpho)]);
  const heads = settled.map((h) => (h.status === 'fulfilled' ? h.value : undefined));
  const top = heads.reduce<bigint | undefined>((a, h) => (h !== undefined && (a === undefined || h > a) ? h : a), undefined);
  const fresh = (h: bigint | undefined): h is bigint => h !== undefined && top !== undefined && h + MAINNET_LAG_BLOCKS >= top;
  const freshHeads = heads.filter(fresh).sort((a, b) => (b > a ? 1 : -1));
  const at = freshHeads.length ? freshHeads[Math.min(2, freshHeads.length) - 1]! - MAINNET_MARGIN_BLOCKS : null;
  const views = await Promise.all(clients.map((c, i) => (at !== null && fresh(heads[i]) && heads[i]! >= at ? readView(c, d, at, now) : null)));
  const pick = <T>(get: (v: MainnetView) => T | undefined, key?: (value: T) => string) => agreedValue(views.map((v) => (v ? get(v) : undefined)), key);
  const markets = new Map<string, MainnetMarket>();
  for (const m of ms) {
    markets.set(marketKey(m), {
      round: pick((v) => v.markets.get(marketKey(m))?.round, roundKey),
      totals: paramErrors.get(marketKey(m)) ?? pick((v) => v.markets.get(marketKey(m))?.totals, totalsKey),
      multiplier: m.b20 ? pick((v) => v.markets.get(marketKey(m))?.multiplier) : null,
    });
  }
  return { markets, loanRound: pick((v) => v.loanRound, roundKey) };
}

/** The params of the markets that have none yet, from every RPC, kept where they agree. Returns why not, by symbol. */
async function readParams(clients: PublicClient[], ms: SkateMarket[], morpho: Address): Promise<Map<string, Error>> {
  const errors = new Map<string, Error>();
  await Promise.all(
    ms
      .filter((m) => !mainnetParams.has(m.mirror!.marketId))
      .map(async (m) => {
        const per = await Promise.allSettled(clients.map((c) => c.readContract({ address: morpho, abi: morphoAbi, functionName: 'idToMarketParams', args: [m.mirror!.marketId] })));
        const agreed = agreedValue(per.map((p) => (p.status === 'fulfilled' ? p.value : undefined)), (p) => p.join(':'));
        if (agreed instanceof Error) errors.set(marketKey(m), new Error(`market params: ${agreed.message}`));
        else mainnetParams.set(m.mirror!.marketId, agreed);
      }),
  );
  return errors;
}

/** One RPC's reads at `blockNumber`. A read that fails is left out, not thrown. */
async function readView(client: PublicClient, d: SkateDeployment, blockNumber: bigint, now: bigint): Promise<MainnetView> {
  const morpho = d.mirror!.morpho;
  const ms = d.markets.filter((m) => m.mirror);
  // Feeds one at a time, not through Multicall3: some only answer readers they allow (deSPXA's NAV feed is "tolled":
  // its Morpho oracle and plain eth_calls, not Multicall3). Each with its decimals, which decideFeed compares.
  const readFeed = (address: Address) =>
    Promise.all([
      client.readContract({ address, abi: FEED_ABI, functionName: 'latestRoundData', blockNumber }),
      client.readContract({ address, abi: FEED_ABI, functionName: 'decimals', blockNumber }),
    ]).then(
      ([r, decimals]): Round => ({ answer: r[1], updatedAt: r[3], decimals }),
      () => undefined,
    );
  const [loanRound, rounds, reads] = await Promise.all([
    readFeed(d.mirror!.loanFeed),
    Promise.all(ms.map((m) => readFeed(m.mirror!.feed))),
    client
      .multicall({
        allowFailure: true,
        blockNumber,
        contracts: ms.flatMap((m) => [
          { address: morpho, abi: morphoAbi, functionName: 'market', args: [m.mirror!.marketId] },
          m.b20 ? { address: m.mirror!.token, abi: MIRROR_ABI, functionName: 'multiplier' } : { address: m.mirror!.token, abi: MIRROR_ABI, functionName: 'balanceOf', args: [morpho] },
        ]) as never[],
      })
      .catch(() => null),
  ]);
  // The rate the IRM gives each market's totals, where both its totals and its params are in hand.
  const priced = ms.flatMap((m, i) => {
    const mk = reads?.[i * 2];
    const p = mainnetParams.get(m.mirror!.marketId);
    return mk?.status === 'success' && p ? [{ m, t: mk.result as readonly bigint[], p }] : [];
  });
  const rates = await client
    .multicall({
      allowFailure: true,
      blockNumber,
      contracts: priced.map(({ t, p: [loanToken, collateralToken, oracle, irm, lltv] }) => ({
        address: irm,
        abi: MIRROR_ABI,
        functionName: 'borrowRateView',
        args: [
          { loanToken, collateralToken, oracle, irm, lltv },
          { totalSupplyAssets: t[0]!, totalSupplyShares: t[1]!, totalBorrowAssets: t[2]!, totalBorrowShares: t[3]!, lastUpdate: t[4]!, fee: t[5]! },
        ],
      })) as never[],
    })
    .catch(() => null);
  const view: MainnetView = { ...(loanRound && { loanRound }), markets: new Map() };
  ms.forEach((m, i) => {
    const k = priced.findIndex((x) => x.m === m);
    const rate = k >= 0 ? rates?.[k] : undefined;
    let totals: Totals | undefined;
    if (rate?.status === 'success') {
      const t = priced[k]!.t;
      const accrued = accrue({ totalSupplyAssets: t[0]!, totalSupplyShares: t[1]!, totalBorrowAssets: t[2]!, totalBorrowShares: t[3]!, lastUpdate: t[4]!, fee: t[5]! }, rate.result as bigint, now);
      totals = { supply: accrued.totalSupplyAssets, borrow: accrued.totalBorrowAssets, rate: rate.result as bigint };
    }
    const mult = reads?.[i * 2 + 1];
    view.markets.set(marketKey(m), {
      ...(rounds[i] && { round: rounds[i] }),
      ...(totals && { totals }),
      ...(m.b20 && mult?.status === 'success' && { multiplier: mult.result as bigint }),
    });
  });
  return view;
}

/** The testnet side of one market. */
interface TestnetMarket {
  round: Round;
  state: ReturnType<typeof accrue>;
  rate: bigint;
  supplyShares: bigint;
  borrowShares: bigint;
  collateral: bigint;
  price: bigint;
  multiplier: bigint | null;
  collateralAllowance: bigint;
}

/**
 * The testnet side: the loan token's (its feed, the keeper's balance and allowance, the IRM's cap), which every step
 * needs, so a failed one throws; and each market's, where a failed read leaves that market out of the run (`failed`),
 * not every market (2026-10-29 final review, T-1).
 */
async function readTestnet(client: PublicClient, d: SkateDeployment, keeper: Address, now: bigint) {
  const loan = d.markets[0]!.loan;
  const ms = d.markets.filter((m) => m.mirror);
  const results = await client.multicall({
    allowFailure: true,
    contracts: [
      { address: loan.feed, abi: FEED_ABI, functionName: 'latestRoundData' },
      { address: loan.address, abi: MIRROR_ABI, functionName: 'balanceOf', args: [keeper] },
      { address: loan.address, abi: MIRROR_ABI, functionName: 'allowance', args: [keeper, d.morpho] },
      { address: d.irm, abi: MIRROR_ABI, functionName: 'MAX_RATE' },
      { address: loan.feed, abi: FEED_ABI, functionName: 'decimals' },
      ...ms.flatMap((m) => [
        { address: m.collateral.feed, abi: FEED_ABI, functionName: 'latestRoundData' },
        { address: m.collateral.feed, abi: FEED_ABI, functionName: 'decimals' },
        { address: d.morpho, abi: morphoAbi, functionName: 'market', args: [m.id] },
        { address: d.morpho, abi: morphoAbi, functionName: 'position', args: [m.id, keeper] },
        { address: d.irm, abi: MIRROR_ABI, functionName: 'rateOf', args: [m.id] },
        { address: m.params.oracle, abi: oracleAbi, functionName: 'price' },
        m.b20
          ? { address: m.collateral.address, abi: MIRROR_ABI, functionName: 'multiplier' }
          : { address: m.collateral.address, abi: MIRROR_ABI, functionName: 'balanceOf', args: [keeper] },
        { address: m.collateral.address, abi: MIRROR_ABI, functionName: 'allowance', args: [keeper, d.morpho] },
      ]),
    ] as never[],
  });
  const loanFailed = results.slice(0, 5).find((r) => r.status !== 'success');
  if (loanFailed) throw loanFailed.error;
  const reads = results.map((r) => r.result) as unknown[];
  const asRound = (r: unknown, decimals: unknown): Round => ({ answer: (r as readonly bigint[])[1]!, updatedAt: (r as readonly bigint[])[3]!, decimals: decimals as number });
  const markets = new Map<string, TestnetMarket>();
  const failed = new Map<string, string>();
  ms.forEach((m, i) => {
    const at = 5 + i * 8;
    const f = results.slice(at, at + 8).find((r) => r.status !== 'success');
    if (f) {
      failed.set(marketKey(m), shortError(f.error));
      return;
    }
    const t = reads[at + 2] as readonly bigint[];
    const rate = reads[at + 4] as bigint;
    const p = reads[at + 3] as readonly bigint[];
    markets.set(marketKey(m), {
      round: asRound(reads[at], reads[at + 1]),
      state: accrue({ totalSupplyAssets: t[0]!, totalSupplyShares: t[1]!, totalBorrowAssets: t[2]!, totalBorrowShares: t[3]!, lastUpdate: t[4]!, fee: t[5]! }, rate, now),
      rate,
      supplyShares: p[0]!,
      borrowShares: p[1]!,
      collateral: p[2]!,
      price: reads[at + 5] as bigint,
      multiplier: m.b20 ? (reads[at + 6] as bigint) : null,
      collateralAllowance: reads[at + 7] as bigint,
    });
  });
  return {
    loanRound: asRound(reads[0], reads[4]),
    loanBalance: reads[1] as bigint,
    loanAllowance: reads[2] as bigint,
    maxRate: reads[3] as bigint,
    markets,
    failed,
  };
}

const params = (m: SkateMarket) => m.params;

export async function runMirror(env: Env, d: SkateDeployment, opts: { deadline?: number } = {}): Promise<MirrorRunSummary> {
  const startedAt = Date.now();
  const actions: MirrorAction[] = [];
  const finish = async (error?: string): Promise<MirrorRunSummary> => {
    const summary: MirrorRunSummary = { startedAt, durationMs: Date.now() - startedAt, chainId: d.chainId, actions, ...(error && { error }) };
    await cachePut(LAST_RUN_KEY, summary, 86_400);
    console.log(formatMirrorSummary(summary));
    return summary;
  };
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!pk) return finish('KEEPER_PK not set or malformed; skipping run');
  const account: PrivateKeyAccount = keeperAccount(pk);
  const keeper = account.address;

  const mainnetUrls = rpcList(env.BASE_RPC_URL || DEFAULT_BASE_RPC, DEFAULT_BASE_RPC);
  // Base Sepolia signs through its listed RPCs in order (keeper/chains.ts BASE_SEPOLIA): Base's own first.
  const { client, send } = chainSigningSender(env, account, BASE_SEPOLIA);
  const wait = async (hash: Hex) => {
    const r = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
    if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
  };
  const outOfTime = () => Date.now() > (opts.deadline ?? Infinity);
  /** One transaction, logged, waited for. Returns whether it landed. */
  const act = async (market: string, action: string, to: Address, data: Hex, kind: Parameters<Sender>[2], detail?: string) => {
    if (outOfTime()) {
      actions.push({ market, action, error: 'out of time' });
      return false;
    }
    try {
      const hash = await send(to, data, kind);
      await wait(hash);
      actions.push({ market, action, txHash: hash, ...(detail && { detail }) });
      return true;
    } catch (err) {
      actions.push({ market, action, error: shortError(err) });
      return false;
    }
  };

  const block = await client.getBlock();
  const now = block.timestamp;
  let main: Awaited<ReturnType<typeof readMainnet>>;
  let test: Awaited<ReturnType<typeof readTestnet>>;
  try {
    // Both sides accrued to one time, the testnet block's, so their totals compare (2026-10-29 D-09).
    [main, test] = await Promise.all([readMainnet(mainnetUrls, d, now), readTestnet(client, d, keeper, now)]);
  } catch (err) {
    return finish(`reads failed: ${shortError(err)}`);
  }
  // A market whose testnet side couldn't be read sits this run out; the others go on.
  for (const [market, error] of test.failed) actions.push({ market, action: 'read', error: `testnet: ${error}` });
  const ms = d.markets.filter((m) => m.mirror && test.markets.has(marketKey(m)));
  const loan = d.markets[0]!.loan;

  // 1. Feed rounds, the loan token's too.
  const feeds: { market: string; feed: Address; mainnet: Round | Error; testnet: Round }[] = [
    { market: loan.symbol, feed: loan.feed, mainnet: main.loanRound, testnet: test.loanRound },
    // Markets on one collateral share its feed: copied once, under the first market's key.
    ...ms
      .filter((m, i) => ms.findIndex((x) => x.collateral.feed.toLowerCase() === m.collateral.feed.toLowerCase()) === i)
      .map((m) => ({ market: marketKey(m), feed: m.collateral.feed, mainnet: main.markets.get(marketKey(m))!.round, testnet: test.markets.get(marketKey(m))!.round })),
  ];
  for (const f of feeds) {
    if (f.mainnet instanceof Error) {
      actions.push({ market: f.market, action: 'feed', error: `mainnet feed: ${f.mainnet.message}` });
      continue;
    }
    const dec = decideFeed(f.mainnet, f.testnet, now);
    if (!dec.update) {
      // Other decimals are a deploy to fix by hand, not a wait: said every run.
      if (f.mainnet.decimals !== f.testnet.decimals) actions.push({ market: f.market, action: 'feed', error: dec.reason });
      continue;
    }
    await act(f.market, 'feed', f.feed, encodeFunctionData({ abi: FEED_ABI, functionName: 'setAnswer', args: [dec.answer, dec.publishedAt] }), 'feed', String(dec.answer));
  }

  // 2. Borrow rates, all changed markets in one call. A market whose totals the mainnet RPCs don't agree on is left
  // as it is, its rate and position both.
  const totals = (m: SkateMarket) => main.markets.get(marketKey(m))!.totals;
  for (const m of ms) {
    const t = totals(m);
    if (t instanceof Error) actions.push({ market: marketKey(m), action: 'rate', error: `mainnet totals: ${t.message}` });
  }
  const changed = ms.filter((m) => {
    const t = totals(m);
    return !(t instanceof Error) && rateDiffers(t.rate, test.markets.get(marketKey(m))!.rate);
  });
  if (changed.length) {
    const rates = changed.map((m) => {
      const r = (totals(m) as Totals).rate;
      return r < test.maxRate ? r : test.maxRate;
    });
    await act(
      changed.map((m) => marketKey(m)).join(','),
      'rate',
      d.irm,
      encodeFunctionData({ abi: MIRROR_ABI, functionName: 'setRates', args: [changed.map(params), rates] }),
      'rate',
    );
  }

  // 3. B20 multipliers.
  for (const m of ms) {
    const want = main.markets.get(marketKey(m))!.multiplier;
    const have = test.markets.get(marketKey(m))!.multiplier;
    if (want instanceof Error) {
      actions.push({ market: marketKey(m), action: 'multiplier', error: `mainnet multiplier: ${want.message}` });
      continue;
    }
    if (!m.b20 || want == null || have == null || want === have) continue;
    await act(marketKey(m), 'multiplier', m.collateral.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'updateMultiplier', args: [want] }), 'multiplier', String(want));
  }

  // 4. Pools back to the oracle, as mainnet's arbitrageurs would.
  if (d.marketMaker && !outOfTime()) {
    try {
      const pools = await client.readContract({ address: d.marketMaker, abi: MIRROR_ABI, functionName: 'misaligned' });
      if (pools.length) await act('pools', 'align', d.marketMaker, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'alignAll' }), 'align', pools.join(','));
    } catch (err) {
      actions.push({ market: 'pools', action: 'align', error: shortError(err) });
    }
  }

  // 5. Supply and borrow: the keeper's position makes up mainnet's totals less everyone else's.
  let loanBalance = test.loanBalance;
  let loanAllowance = test.loanAllowance;
  const haveLoan = async (market: string, amount: bigint) => {
    if (loanBalance < amount) {
      const mint = amount - loanBalance;
      if (!(await act(market, 'mint', loan.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'mint', args: [keeper, mint] }), 'mint', String(mint)))) return false;
      loanBalance += mint;
    }
    if (loanAllowance < amount) {
      if (!(await act(market, 'approve', loan.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'approve', args: [d.morpho, maxUint256] }), 'approve'))) return false;
      loanAllowance = maxUint256;
    }
    return true;
  };
  for (const m of ms) {
    const mm = totals(m);
    const t = test.markets.get(marketKey(m))!;
    if (mm instanceof Error) continue;
    const keeperSupply = toAssetsDown(t.supplyShares, t.state.totalSupplyAssets, t.state.totalSupplyShares);
    const keeperBorrow = toAssetsUp(t.borrowShares, t.state.totalBorrowAssets, t.state.totalBorrowShares);
    const plan = decidePosition({
      mainnet: { supply: mm.supply, borrow: mm.borrow },
      testnet: { supply: t.state.totalSupplyAssets, borrow: t.state.totalBorrowAssets },
      keeper: { supply: keeperSupply, borrow: keeperBorrow },
      collateralValue: (t.collateral * t.price) / ORACLE_PRICE_SCALE,
      lltv: m.params.lltv,
      loanDecimals: m.loan.decimals,
    });
    const mp = params(m);
    if (plan.supply > 0n && (await haveLoan(marketKey(m), plan.supply))) {
      if (await act(marketKey(m), 'supply', d.morpho, encodeFunctionData({ abi: morphoAbi, functionName: 'supply', args: [mp, plan.supply, 0n, keeper, '0x'] }), 'supply', String(plan.supply))) loanBalance -= plan.supply;
    }
    if (plan.borrow < 0n) {
      const repay = -plan.borrow;
      if (await haveLoan(marketKey(m), repay + repay / 100n + 1n)) {
        const args = plan.repayAll ? ([mp, 0n, t.borrowShares, keeper, '0x'] as const) : ([mp, repay, 0n, keeper, '0x'] as const);
        if (await act(marketKey(m), 'repay', d.morpho, encodeFunctionData({ abi: morphoAbi, functionName: 'repay', args }), 'repay', String(repay))) loanBalance -= repay;
      }
    }
    if (plan.borrow > 0n) {
      if (plan.collateralValue > 0n) {
        // A little over the value, so the oracle moving before it lands doesn't leave it short. `t.price` is from before
        // step 1 copied this run's rounds (2026-10-29 D-09): a feed moves at most 25% a copy (decideFeed), so a borrow
        // sized at the old price lands at most a third over KEEPER_TOPUP_LTV_SHARE (a quarter of the way to
        // liquidation), under KEEPER_MAX_LTV_SHARE, and Morpho checks it at the new price.
        const amount = (plan.collateralValue * ORACLE_PRICE_SCALE * 101n) / (t.price * 100n) + 1n;
        const minted = await act(marketKey(m), 'mint collateral', m.collateral.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'mint', args: [keeper, amount] }), 'mint', String(amount));
        const approved =
          minted &&
          (t.collateralAllowance >= amount ||
            (await act(marketKey(m), 'approve collateral', m.collateral.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'approve', args: [d.morpho, maxUint256] }), 'approve')));
        const supplied =
          approved &&
          (await act(marketKey(m), 'collateral', d.morpho, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'supplyCollateral', args: [mp, amount, keeper, '0x'] }), 'collateral', String(amount)));
        if (!supplied) continue;
      }
      if (await act(marketKey(m), 'borrow', d.morpho, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'borrow', args: [mp, plan.borrow, 0n, keeper, keeper] }), 'borrow', String(plan.borrow))) loanBalance += plan.borrow;
    }
    if (plan.supply < 0n) {
      const amount = -plan.supply;
      if (await act(marketKey(m), 'withdraw', d.morpho, encodeFunctionData({ abi: morphoAbi, functionName: 'withdraw', args: [mp, amount, 0n, keeper, keeper] }), 'withdraw', String(amount))) loanBalance += amount;
    }
  }
  return finish();
}

export function formatMirrorSummary(s: MirrorRunSummary): string {
  const head = `[mirror] chain ${s.chainId} ${s.durationMs}ms`;
  if (s.error) return `${head}: ${s.error}`;
  if (!s.actions.length) return `${head}: in step with mainnet`;
  return `${head}: ${s.actions.map((a) => `${a.market} ${a.action}${a.detail ? ` ${a.detail}` : ''}${a.txHash ? ` ${a.txHash}` : ''}${a.error ? ` FAILED (${a.error})` : ''}`).join(' | ')}`;
}
