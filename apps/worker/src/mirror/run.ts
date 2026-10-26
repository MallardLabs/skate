// The mirror keeper: every minute, copies Base mainnet's Morpho stock markets onto their Base Sepolia mirror
// (contracts/script/BaseMirror.sol): feed rounds, the borrow rate (SkateMirrorIrm), the supplied and borrowed USDC
// (from the keeper's own position, net of testers'), each B20 stock's multiplier, and the pools back to the oracle.
// It signs on its own chain, so it runs beside the Robinhood keeper chain, under a lease of its own.
import { baseSepolia, deployments, morphoAbi, oracleAbi, accrue, toAssetsDown, toAssetsUp, ORACLE_PRICE_SCALE, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import { createPublicClient, createWalletClient, encodeFunctionData, maxUint256, parseAbi, type Address, type Hex, type PrivateKeyAccount, type PublicClient } from 'viem';
import { base } from 'viem/chains';
import { cacheGet, cachePut } from '../cache';
import type { Env } from '../env';
import { runChunks } from '../chunks/run';
import { keeperTransport, rpcList, shortError } from '../keeper/chain';
import { keeperChain } from '../keeper/chains';
import { runTrims } from '../trims/run';
import { DEFAULT_BASE_RPC, DEFAULT_BASE_SEPOLIA_RPC } from '../keeper/config';
import { CHAIN_DEADLINE_MS, step, takeLease, type Lease } from '../keeper/schedule';
import { keeperAccount, normalizePrivateKey } from '../keeper/run';
import { keeperSender, receiptWait, type Sender } from '../keeper/send';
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

/** Mainnet's side of one market: feed round, totals accrued to now, borrow rate, and the B20 multiplier. */
interface MainnetMarket {
  round: Round | null;
  supply: bigint;
  borrow: bigint;
  rate: bigint;
  multiplier: bigint | null;
}

/** Each mainnet market's params never change: read once per isolate. */
const mainnetParams = new Map<string, readonly [Address, Address, Address, Address, bigint]>();

async function readMainnet(client: PublicClient, d: SkateDeployment, now: bigint): Promise<{ markets: Map<string, MainnetMarket>; loanRound: Round | null }> {
  const morpho = d.mirror!.morpho;
  const ms = d.markets.filter((m) => m.mirror);
  for (const m of ms) {
    if (mainnetParams.has(m.mirror!.marketId)) continue;
    mainnetParams.set(m.mirror!.marketId, await client.readContract({ address: morpho, abi: morphoAbi, functionName: 'idToMarketParams', args: [m.mirror!.marketId] }));
  }
  // Feeds one at a time, not through Multicall3: some only answer readers they allow (deSPXA's NAV feed is "tolled":
  // its Morpho oracle and plain eth_calls, not Multicall3).
  const round = (r: { status: string; result?: unknown }): Round | null =>
    r.status === 'success' ? { answer: (r.result as readonly bigint[])[1]!, updatedAt: (r.result as readonly bigint[])[3]! } : null;
  const readFeed = (address: Address) =>
    client.readContract({ address, abi: FEED_ABI, functionName: 'latestRoundData' }).then(
      (result) => round({ status: 'success', result }),
      () => null,
    );
  const [loanRound, rounds, reads] = await Promise.all([
    readFeed(d.mirror!.loanFeed),
    Promise.all(ms.map((m) => readFeed(m.mirror!.feed))),
    client.multicall({
      allowFailure: true,
      contracts: ms.flatMap((m) => [
        { address: morpho, abi: morphoAbi, functionName: 'market', args: [m.mirror!.marketId] },
        m.b20 ? { address: m.mirror!.token, abi: MIRROR_ABI, functionName: 'multiplier' } : { address: m.mirror!.token, abi: MIRROR_ABI, functionName: 'balanceOf', args: [morpho] },
      ]) as never[],
    }),
  ]);
  const markets = new Map<string, MainnetMarket>();
  const rates = await client.multicall({
    allowFailure: true,
    contracts: ms.map((m, i) => {
      const [loanToken, collateralToken, oracle, irm, lltv] = mainnetParams.get(m.mirror!.marketId)!;
      const mk = reads[i * 2]!.result as readonly bigint[] | undefined;
      return {
        address: irm,
        abi: MIRROR_ABI,
        functionName: 'borrowRateView',
        args: [
          { loanToken, collateralToken, oracle, irm, lltv },
          mk
            ? { totalSupplyAssets: mk[0]!, totalSupplyShares: mk[1]!, totalBorrowAssets: mk[2]!, totalBorrowShares: mk[3]!, lastUpdate: mk[4]!, fee: mk[5]! }
            : { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 0n, totalBorrowShares: 0n, lastUpdate: 0n, fee: 0n },
        ],
      };
    }) as never[],
  });
  ms.forEach((m, i) => {
    const mk = reads[i * 2]!;
    const rate = rates[i]!;
    if (mk.status !== 'success' || rate.status !== 'success') return;
    const t = mk.result as readonly bigint[];
    const accrued = accrue(
      { totalSupplyAssets: t[0]!, totalSupplyShares: t[1]!, totalBorrowAssets: t[2]!, totalBorrowShares: t[3]!, lastUpdate: t[4]!, fee: t[5]! },
      rate.result as bigint,
      now,
    );
    const mult = reads[i * 2 + 1]!;
    markets.set(m.symbol, {
      round: rounds[i] ?? null,
      supply: accrued.totalSupplyAssets,
      borrow: accrued.totalBorrowAssets,
      rate: rate.result as bigint,
      multiplier: m.b20 && mult.status === 'success' ? (mult.result as bigint) : null,
    });
  });
  return { markets, loanRound };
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

async function readTestnet(client: PublicClient, d: SkateDeployment, keeper: Address, now: bigint) {
  const loan = d.markets[0]!.loan;
  const ms = d.markets.filter((m) => m.mirror);
  const reads: unknown[] = await client.multicall({
    allowFailure: false,
    contracts: [
      { address: loan.feed, abi: FEED_ABI, functionName: 'latestRoundData' },
      { address: loan.address, abi: MIRROR_ABI, functionName: 'balanceOf', args: [keeper] },
      { address: loan.address, abi: MIRROR_ABI, functionName: 'allowance', args: [keeper, d.morpho] },
      { address: d.irm, abi: MIRROR_ABI, functionName: 'MAX_RATE' },
      ...ms.flatMap((m) => [
        { address: m.collateral.feed, abi: FEED_ABI, functionName: 'latestRoundData' },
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
  const asRound = (r: unknown): Round => ({ answer: (r as readonly bigint[])[1]!, updatedAt: (r as readonly bigint[])[3]! });
  const markets = new Map<string, TestnetMarket>();
  ms.forEach((m, i) => {
    const at = 4 + i * 7;
    const t = reads[at + 1] as readonly bigint[];
    const rate = reads[at + 3] as bigint;
    const p = reads[at + 2] as readonly bigint[];
    markets.set(m.symbol, {
      round: asRound(reads[at]),
      state: accrue({ totalSupplyAssets: t[0]!, totalSupplyShares: t[1]!, totalBorrowAssets: t[2]!, totalBorrowShares: t[3]!, lastUpdate: t[4]!, fee: t[5]! }, rate, now),
      rate,
      supplyShares: p[0]!,
      borrowShares: p[1]!,
      collateral: p[2]!,
      price: reads[at + 4] as bigint,
      multiplier: m.b20 ? (reads[at + 5] as bigint) : null,
      collateralAllowance: reads[at + 6] as bigint,
    });
  });
  return {
    loanRound: asRound(reads[0]),
    loanBalance: reads[1] as bigint,
    loanAllowance: reads[2] as bigint,
    maxRate: reads[3] as bigint,
    markets,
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

  const mainnet = createPublicClient({ chain: base, transport: keeperTransport(rpcList(env.BASE_RPC_URL || DEFAULT_BASE_RPC, DEFAULT_BASE_RPC), true) }) as PublicClient;
  // Signing state comes from the first entry only (as the Robinhood keeper's does): never a third-party fallback.
  const signUrl = rpcList(env.BASE_SEPOLIA_RPC_URL || DEFAULT_BASE_SEPOLIA_RPC, DEFAULT_BASE_SEPOLIA_RPC)[0]!;
  const client = createPublicClient({ chain: baseSepolia, transport: keeperTransport([signUrl]), pollingInterval: 1_000 }) as PublicClient;
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: keeperTransport([signUrl]) });
  const send: Sender = keeperSender(client, keeper, (tx) => wallet.sendTransaction(tx));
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
    [main, test] = await Promise.all([readMainnet(mainnet, d, BigInt(Math.floor(Date.now() / 1000))), readTestnet(client, d, keeper, now)]);
  } catch (err) {
    return finish(`reads failed: ${shortError(err)}`);
  }
  const ms = d.markets.filter((m) => m.mirror);
  const loan = d.markets[0]!.loan;

  // 1. Feed rounds, the loan token's too.
  const feeds: { market: string; feed: Address; mainnet: Round | null; testnet: Round }[] = [
    { market: loan.symbol, feed: loan.feed, mainnet: main.loanRound, testnet: test.loanRound },
    ...ms.map((m) => ({ market: m.symbol, feed: m.collateral.feed, mainnet: main.markets.get(m.symbol)?.round ?? null, testnet: test.markets.get(m.symbol)!.round })),
  ];
  for (const f of feeds) {
    if (!f.mainnet) {
      actions.push({ market: f.market, action: 'feed', error: 'mainnet feed unreadable' });
      continue;
    }
    const dec = decideFeed(f.mainnet, f.testnet, now);
    if (!dec.update) continue;
    await act(f.market, 'feed', f.feed, encodeFunctionData({ abi: FEED_ABI, functionName: 'setAnswer', args: [dec.answer, dec.publishedAt] }), 'feed', String(dec.answer));
  }

  // 2. Borrow rates, all changed markets in one call.
  const changed = ms.filter((m) => {
    const mm = main.markets.get(m.symbol);
    return mm && rateDiffers(mm.rate, test.markets.get(m.symbol)!.rate);
  });
  if (changed.length) {
    const rates = changed.map((m) => {
      const r = main.markets.get(m.symbol)!.rate;
      return r < test.maxRate ? r : test.maxRate;
    });
    await act(
      changed.map((m) => m.symbol).join(','),
      'rate',
      d.irm,
      encodeFunctionData({ abi: MIRROR_ABI, functionName: 'setRates', args: [changed.map(params), rates] }),
      'rate',
    );
  }

  // 3. B20 multipliers.
  for (const m of ms) {
    const want = main.markets.get(m.symbol)?.multiplier;
    const have = test.markets.get(m.symbol)!.multiplier;
    if (!m.b20 || want == null || have == null || want === have) continue;
    await act(m.symbol, 'multiplier', m.collateral.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'updateMultiplier', args: [want] }), 'multiplier', String(want));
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
    const mm = main.markets.get(m.symbol);
    const t = test.markets.get(m.symbol)!;
    if (!mm) continue;
    const keeperSupply = toAssetsDown(t.supplyShares, t.state.totalSupplyAssets, t.state.totalSupplyShares);
    const keeperBorrow = toAssetsUp(t.borrowShares, t.state.totalBorrowAssets, t.state.totalBorrowShares);
    const plan = decidePosition({
      mainnet: { supply: mm.supply, borrow: mm.borrow },
      testnet: { supply: t.state.totalSupplyAssets, borrow: t.state.totalBorrowAssets },
      keeper: { supply: keeperSupply, borrow: keeperBorrow },
      collateralValue: (t.collateral * t.price) / ORACLE_PRICE_SCALE,
      lltv: m.params.lltv,
    });
    const mp = params(m);
    if (plan.supply > 0n && (await haveLoan(m.symbol, plan.supply))) {
      if (await act(m.symbol, 'supply', d.morpho, encodeFunctionData({ abi: morphoAbi, functionName: 'supply', args: [mp, plan.supply, 0n, keeper, '0x'] }), 'supply', String(plan.supply))) loanBalance -= plan.supply;
    }
    if (plan.borrow < 0n) {
      const repay = -plan.borrow;
      if (await haveLoan(m.symbol, repay + repay / 100n + 1n)) {
        const args = plan.repayAll ? ([mp, 0n, t.borrowShares, keeper, '0x'] as const) : ([mp, repay, 0n, keeper, '0x'] as const);
        if (await act(m.symbol, 'repay', d.morpho, encodeFunctionData({ abi: morphoAbi, functionName: 'repay', args }), 'repay', String(repay))) loanBalance -= repay;
      }
    }
    if (plan.borrow > 0n) {
      if (plan.collateralValue > 0n) {
        // A little over the value, so the oracle moving before it lands doesn't leave it short.
        const amount = (plan.collateralValue * ORACLE_PRICE_SCALE * 101n) / (t.price * 100n) + 1n;
        const minted = await act(m.symbol, 'mint collateral', m.collateral.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'mint', args: [keeper, amount] }), 'mint', String(amount));
        const approved =
          minted &&
          (t.collateralAllowance >= amount ||
            (await act(m.symbol, 'approve collateral', m.collateral.address, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'approve', args: [d.morpho, maxUint256] }), 'approve')));
        const supplied =
          approved &&
          (await act(m.symbol, 'collateral', d.morpho, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'supplyCollateral', args: [mp, amount, keeper, '0x'] }), 'collateral', String(amount)));
        if (!supplied) continue;
      }
      if (await act(m.symbol, 'borrow', d.morpho, encodeFunctionData({ abi: MIRROR_ABI, functionName: 'borrow', args: [mp, plan.borrow, 0n, keeper, keeper] }), 'borrow', String(plan.borrow))) loanBalance += plan.borrow;
    }
    if (plan.supply < 0n) {
      const amount = -plan.supply;
      if (await act(m.symbol, 'withdraw', d.morpho, encodeFunctionData({ abi: morphoAbi, functionName: 'withdraw', args: [mp, amount, 0n, keeper, keeper] }), 'withdraw', String(amount))) loanBalance += amount;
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
