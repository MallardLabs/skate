import { marketKey, type SkateDeployment } from '@skate/sdk';
import { encodeFunctionData, maxUint256, type Address, type Hex, type PublicClient } from 'viem';
import { cacheGet, cachePut } from '../cache';
import type { Env } from '../env';
import { errorMessage } from '../http';
import { rpcList, shortError } from '../keeper/chain';
import { DEFAULT_MAINNET_RPC } from '../keeper/config';
import { keeperAccount, normalizePrivateKey, signingSender } from '../keeper/run';
import { receiptWait, type Sender } from '../keeper/send';
import type { MirrorMoveAction, RateMove, RatesRunSummary } from '../types';
import { readRates, ratesDeployment, type RateMarketState } from './chain';
import {
  ERC20_ABI,
  mirrorFor,
  MOCK_TOKEN_ABI,
  MORPHO_RATES_ABI,
  rampUtilization,
  rateMirrors,
  rateTargets,
  targetFor,
  type RateMirrors,
  type RateTargets,
} from './config';
import { decideRateMove } from './decide';
import { collateralFor, mainnetTotals, planMirror, readMainnetMarkets, type MainnetMarketRead } from './mirror';

const LAST_RUN_KEY = 'rates:lastRun:v1';
const RECEIPT_TIMEOUT_MS = 20_000;
/** The longest the mirrored markets wait for mainnet's reads (an RPC that hangs mustn't take the minute). */
const MAINNET_READ_MS = 10_000;

let lastRun: RatesRunSummary | null = null;

export async function getLastRatesRun(): Promise<RatesRunSummary | null> {
  const cachedRun = await cacheGet<RatesRunSummary>(LAST_RUN_KEY);
  if (cachedRun && (!lastRun || cachedRun.startedAt >= lastRun.startedAt)) return cachedRun;
  return lastRun;
}

/** A loan-token amount in whole tokens, at its market's decimals (2026-10-29 D-07). */
const whole = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;

/**
 * The rate keeper's step: for each market in RATE_TARGETS, borrow or repay USDG from the keeper's own position
 * (SetupRateKeeper gives it collateral) so the borrow APY sits on the target. One transaction per market at most,
 * sent in sequence. Each market in RATE_MIRRORS instead copies its mainnet market's supply and borrow (./mirror.ts):
 * a few transactions when mainnet moved. Markets are named by key (marketKey), so NVDA's target never steers
 * NVDA-galaxy, which shares its collateral. Runs after the price keeper with the same key; everything it reads is
 * re-read each run, so a run that fails part-way is simply finished by the next one.
 * @param opts.deployment Overrides the SDK's testnet deployment (tests, forks).
 * @param opts.deadline Unix ms the minute's chain must be done by: no move starts after it, and receipt waits end by it.
 */
export async function runRates(env: Env, opts: { deployment?: SkateDeployment | null; deadline?: number } = {}): Promise<RatesRunSummary> {
  const startedAt = Date.now();
  const finish = async (keeper: string | null, moves: RateMove[], error?: string): Promise<RatesRunSummary> => {
    const summary: RatesRunSummary = { startedAt, durationMs: Date.now() - startedAt, keeper, moves, ...(error && { error }) };
    lastRun = summary;
    await cachePut(LAST_RUN_KEY, summary, 86_400);
    console.log(formatRates(summary));
    return summary;
  };

  let targets: RateTargets | null;
  let mirrors: RateMirrors;
  try {
    targets = rateTargets(env);
    mirrors = rateMirrors(env);
  } catch (err) {
    return finish(null, [], errorMessage(err));
  }
  if (!targets) return finish(null, [], 'RATE_TARGETS not set; rate keeper off');
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!pk) return finish(null, [], 'KEEPER_PK not set or malformed; skipping run');
  const account = keeperAccount(pk);
  const d = opts.deployment === undefined ? ratesDeployment() : opts.deployment;
  if (!d) return finish(account.address, [], 'no testnet deployment in @skate/sdk yet (MigrateToUniswap, then sync-deployments)');

  // Every read here sizes a borrow or a repay, so all of it comes from the RPC the keeper signs from.
  const { client, send: sendTx } = signingSender(env, account);

  // A transaction still pending (an earlier move, or a price keeper receipt that timed out) means the state read below
  // may be about to change. Moving on top of it could double a move, so wait for the next run.
  const ramp = rampUtilization(env);
  let snap: Awaited<ReturnType<typeof readRates>>;
  // Mainnet's side of the mirrored markets, from every MAINNET_RPC_URL entry on its own, read while the testnet is.
  const mirrorIds = d.markets.flatMap((m) => {
    const id = mirrorFor(mirrors, marketKey(m));
    return id ? [id] : [];
  });
  const mainnetRead = readMainnetMarkets(rpcList(env.MAINNET_RPC_URL, DEFAULT_MAINNET_RPC), mirrorIds);
  try {
    const [mined, pending] = await Promise.all([
      client.getTransactionCount({ address: account.address, blockTag: 'latest' }),
      client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    ]);
    if (pending > mined) return finish(account.address, [], 'keeper has unconfirmed transactions; waiting for the next run');
    snap = await readRates(client, d, targets, account.address, ramp, mirrors);
  } catch (err) {
    return finish(account.address, [], `testnet RPC unavailable: ${shortError(err)}`);
  }
  let usdgLeft = snap.keeperUsdg;
  let allowance = snap.keeperAllowance;
  const moves: RateMove[] = snap.failed
    .filter((key) => targetFor(targets!, key) !== null || mirrorFor(mirrors, key) !== null)
    .map((market) => ({ market, action: 'failed', error: 'market unreadable' }));
  const mirrored = snap.markets.filter((s) => s.mirror);
  const mainnet = mirrored.length
    ? await within(mainnetRead, Math.min(MAINNET_READ_MS, (opts.deadline ?? Infinity) - Date.now()), new Map<string, MainnetMarketRead | Error>())
    : new Map<string, MainnetMarketRead | Error>();
  const tokens = mirrored.length ? await readMirrorTokens(client, d, account.address, mirrored) : null;

  const confirmed = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
    if (receipt.status !== 'success') throw new Error(`tx ${hash} reverted`);
  };

  for (const s of snap.markets) {
    if (s.mirror) {
      if (Date.now() > (opts.deadline ?? Infinity)) {
        moves.push({ market: s.key, action: 'hold', reason: 'out of time', borrowApy: s.borrowApy });
        continue;
      }
      const usdg = { left: usdgLeft, allowance };
      await mirrorMarket(s, mainnet.get(s.mirror.toLowerCase()), snap.blockTimestamp, {
        send: sendTx,
        confirmed,
        keeper: account.address,
        d,
        usdg,
        tokens: tokens!,
        moves,
        deadline: opts.deadline,
      });
      usdgLeft = usdg.left;
      allowance = usdg.allowance;
      continue;
    }
    if (s.targetApy === null) continue;
    const market = s.key;
    if (Date.now() > (opts.deadline ?? Infinity)) {
      moves.push({ market, action: 'hold', reason: 'out of time', borrowApy: s.borrowApy });
      continue;
    }
    // Re-decide with the USDG left after earlier repays and borrows in this run.
    const decision = decideRateMove({
      targetApy: s.targetApy,
      rateAtTarget: s.rateAtTarget,
      supply: s.supply,
      borrow: s.borrow,
      keeperDebt: s.keeperDebt,
      keeperCapacity: s.keeperCapacity,
      keeperUsdg: usdgLeft,
      rampUtilization: ramp,
    });
    if (decision.action === 'hold') {
      moves.push({ market, action: 'hold', reason: decision.reason, borrowApy: decision.borrowApy });
      continue;
    }
    let repaidAll = false;
    try {
      let hash: Hex;
      if (decision.action === 'borrow') {
        const data = encodeFunctionData({
          abi: MORPHO_RATES_ABI,
          functionName: 'borrow',
          args: [s.market.params, decision.amount, 0n, account.address, account.address],
        });
        hash = await sendTx(d.morpho, data, 'borrow');
      } else {
        if (allowance < decision.amount) {
          const approval = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [d.morpho, maxUint256] });
          await confirmed(await sendTx(d.usdg, approval, 'approve'));
          allowance = maxUint256;
        }
        // Clearing the whole debt goes by shares (no dust left), when the keeper can cover a little interest on top.
        const all = decision.amount >= s.keeperDebt && usdgLeft > s.keeperDebt + s.keeperDebt / 1000n;
        repaidAll = all;
        const data = encodeFunctionData({
          abi: MORPHO_RATES_ABI,
          functionName: 'repay',
          args: [s.market.params, all ? 0n : decision.amount, all ? s.keeperBorrowShares : 0n, account.address, '0x'],
        });
        hash = await sendTx(d.morpho, data, 'repay');
      }
      await confirmed(hash);
      usdgLeft = usdgAfter(usdgLeft, decision.action, decision.amount, repaidAll ? s.keeperDebt : null);
      moves.push({
        market,
        action: decision.action,
        amount: whole(decision.amount, s.market.loan.decimals),
        txHash: hash,
        borrowApy: decision.borrowApy,
        expectedApy: decision.expectedApy,
      });
    } catch (err) {
      moves.push({ market, action: 'failed', error: shortError(err) });
    }
  }

  return finish(account.address, moves);
}

/**
 * The keeper's USDG after a move: a borrow adds what it took, a repay takes what it paid. A repay by shares
 * (`repaidAllDebt`: the debt as read) paid the debt as it stood when it landed, a little over the read's: counted at the
 * most it could be, the 0.1% over the debt the keeper had to hold to send it (2026-10-29 D-11), so a later market's
 * repay this run can't ask for more than is left.
 */
export function usdgAfter(left: bigint, action: 'borrow' | 'repay', amount: bigint, repaidAllDebt: bigint | null = null): bigint {
  if (action === 'borrow') return left + amount;
  const paid = repaidAllDebt === null ? amount : repaidAllDebt + repaidAllDebt / 1000n;
  return left > paid ? left - paid : 0n;
}

/** `p`, or `fallback` once `ms` have passed without it. */
async function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), Math.max(0, ms))));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The keeper's own tokens a mirror spends: its collateral per token (lowercase), and the mints it may make. */
export interface MirrorTokens {
  usdgMinter: boolean;
  collateral: Map<string, { balance: bigint; allowance: bigint; minter: boolean }>;
}

/**
 * The keeper's balance and Morpho allowance of each mirrored market's collateral, and whether it may mint that and the
 * loan token (SkateMockToken.isMinter: only where the deployer made it a minter). A read that fails counts as nothing
 * held and no minter, so the mirror waits for funding rather than send what would revert.
 */
async function readMirrorTokens(client: PublicClient, d: SkateDeployment, keeper: Address, ms: readonly RateMarketState[]): Promise<MirrorTokens> {
  const tokens = [...new Set(ms.map((s) => s.market.collateral.address.toLowerCase() as Address))];
  const results = await client
    .multicall({
      allowFailure: true,
      contracts: [
        { address: d.usdg, abi: MOCK_TOKEN_ABI, functionName: 'isMinter', args: [keeper] },
        ...tokens.flatMap((t) => [
          { address: t, abi: ERC20_ABI, functionName: 'balanceOf', args: [keeper] },
          { address: t, abi: ERC20_ABI, functionName: 'allowance', args: [keeper, d.morpho] },
          { address: t, abi: MOCK_TOKEN_ABI, functionName: 'isMinter', args: [keeper] },
        ]),
      ] as never[],
    })
    .catch(() => null);
  const ok = <T>(i: number, fallback: T): T => {
    const r = results?.[i] as { status: string; result?: unknown } | undefined;
    return r?.status === 'success' ? (r.result as T) : fallback;
  };
  return {
    usdgMinter: ok(0, false),
    collateral: new Map(tokens.map((t, i) => [t, { balance: ok(1 + 3 * i, 0n), allowance: ok(2 + 3 * i, 0n), minter: ok(3 + 3 * i, false) }])),
  };
}

interface MirrorContext {
  send: Sender;
  confirmed: (hash: Hex) => Promise<void>;
  keeper: Address;
  d: SkateDeployment;
  /** The keeper's USDG and its Morpho allowance as this run leaves them, updated in place. */
  usdg: { left: bigint; allowance: bigint };
  tokens: MirrorTokens;
  moves: RateMove[];
  deadline?: number;
}

/**
 * One mirrored market's step toward mainnet's supply and borrow, in the Base mirror's order: supply, repay, collateral
 * then borrow, withdraw. It spends the keeper's own USDG and collateral (SetupRateKeeper's), and mints either only where
 * the keeper is a minter of that token; short of both, the step says what it needs and waits.
 */
async function mirrorMarket(s: RateMarketState, read: MainnetMarketRead | Error | undefined, now: bigint, c: MirrorContext): Promise<void> {
  const market = s.key;
  const main = mainnetTotals(read, s.market, now);
  if (main instanceof Error) {
    c.moves.push({ market, action: 'failed', error: `mainnet: ${main.message}` });
    return;
  }
  const plan = planMirror(s, main);
  if (plan.supply === 0n && plan.borrow === 0n) {
    c.moves.push({ market, action: 'hold', reason: 'in step with mainnet', borrowApy: s.borrowApy });
    return;
  }
  const loanDecimals = s.market.loan.decimals;
  const coll = s.market.collateral;
  const mp = s.market.params;
  const k = c.keeper;
  /** One transaction, waited for and recorded. Whether it landed. */
  const act = async (action: MirrorMoveAction, to: Address, data: Hex, kind: Parameters<Sender>[2], raw: bigint, decimals = loanDecimals): Promise<boolean> => {
    if (Date.now() > (c.deadline ?? Infinity)) {
      c.moves.push({ market, action: 'failed', error: `${action}: out of time` });
      return false;
    }
    try {
      const hash = await c.send(to, data, kind);
      await c.confirmed(hash);
      c.moves.push({ market, action, amount: Number(raw) / 10 ** decimals, txHash: hash, mirror: true });
      return true;
    } catch (err) {
      c.moves.push({ market, action: 'failed', error: `${action}: ${shortError(err)}` });
      return false;
    }
  };
  const approve = async (token: Address, what: string): Promise<boolean> => {
    try {
      await c.confirmed(await c.send(token, encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [c.d.morpho, maxUint256] }), 'approve'));
      return true;
    } catch (err) {
      c.moves.push({ market, action: 'failed', error: `approve ${what}: ${shortError(err)}` });
      return false;
    }
  };
  /** `amount` of USDG in hand and approved to Morpho, minting the shortfall where the keeper may. */
  const haveUsdg = async (amount: bigint): Promise<boolean> => {
    if (c.usdg.left < amount) {
      if (!c.tokens.usdgMinter) {
        c.moves.push({ market, action: 'failed', error: `keeper short of ${s.market.loan.symbol}: fund it or make it a minter` });
        return false;
      }
      const mint = amount - c.usdg.left;
      if (!(await act('mint', c.d.usdg, encodeFunctionData({ abi: MOCK_TOKEN_ABI, functionName: 'mint', args: [k, mint] }), 'mint', mint))) return false;
      c.usdg.left += mint;
    }
    if (c.usdg.allowance < amount) {
      if (!(await approve(c.d.usdg, s.market.loan.symbol))) return false;
      c.usdg.allowance = maxUint256;
    }
    return true;
  };

  if (plan.supply > 0n && (await haveUsdg(plan.supply))) {
    const data = encodeFunctionData({ abi: MORPHO_RATES_ABI, functionName: 'supply', args: [mp, plan.supply, 0n, k, '0x'] });
    if (await act('supply', c.d.morpho, data, 'supply', plan.supply)) c.usdg.left -= plan.supply;
  }
  if (plan.borrow < 0n) {
    const repay = -plan.borrow;
    // All of it goes by shares, and what's owed by then is a little over the read: hold 1% over it.
    if (await haveUsdg(repay + repay / 100n + 1n)) {
      const args = plan.repayAll ? ([mp, 0n, s.keeperBorrowShares, k, '0x'] as const) : ([mp, repay, 0n, k, '0x'] as const);
      if (await act('repay', c.d.morpho, encodeFunctionData({ abi: MORPHO_RATES_ABI, functionName: 'repay', args }), 'repay', repay)) {
        c.usdg.left = usdgAfter(c.usdg.left, 'repay', repay, plan.repayAll ? s.keeperDebt : null);
      }
    }
  }
  if (plan.borrow > 0n) {
    if (plan.collateralValue > 0n) {
      const amount = collateralFor(plan.collateralValue, s.oraclePrice);
      const held = c.tokens.collateral.get(coll.address.toLowerCase()) ?? { balance: 0n, allowance: 0n, minter: false };
      if (held.balance < amount) {
        if (!held.minter) {
          c.moves.push({ market, action: 'failed', error: `keeper needs ${coll.symbol} collateral: run SetupRateKeeper or make it a minter` });
          return;
        }
        const mint = amount - held.balance;
        const data = encodeFunctionData({ abi: MOCK_TOKEN_ABI, functionName: 'mint', args: [k, mint] });
        if (!(await act('mint collateral', coll.address, data, 'mint', mint, coll.decimals))) return;
        held.balance += mint;
      }
      if (held.allowance < amount) {
        if (!(await approve(coll.address, coll.symbol))) return;
        held.allowance = maxUint256;
      }
      const data = encodeFunctionData({ abi: MORPHO_RATES_ABI, functionName: 'supplyCollateral', args: [mp, amount, k, '0x'] });
      if (!(await act('collateral', c.d.morpho, data, 'collateral', amount, coll.decimals))) return;
      held.balance -= amount;
    }
    const data = encodeFunctionData({ abi: MORPHO_RATES_ABI, functionName: 'borrow', args: [mp, plan.borrow, 0n, k, k] });
    if (await act('borrow', c.d.morpho, data, 'borrow', plan.borrow)) c.usdg.left += plan.borrow;
  }
  if (plan.supply < 0n) {
    const amount = -plan.supply;
    const data = encodeFunctionData({ abi: MORPHO_RATES_ABI, functionName: 'withdraw', args: [mp, amount, 0n, k, k] });
    if (await act('withdraw', c.d.morpho, data, 'withdraw', amount)) c.usdg.left += amount;
  }
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

export function formatRates(s: RatesRunSummary): string {
  const head = `[rates] ${s.keeper ?? 'no key'} ${s.durationMs}ms`;
  if (s.error) return `${head}: ${s.error}`;
  const parts = s.moves.map((m) => {
    if (m.action === 'hold') return `${m.market} hold at ${pct(m.borrowApy)} (${m.reason})`;
    if (m.action === 'failed') return `${m.market} FAILED (${m.error})`;
    if ('mirror' in m) return `${m.market} mirror ${m.action} ${m.amount.toFixed(0)} ${m.txHash}`;
    return `${m.market} ${m.action} ${m.amount.toFixed(0)} USDG ${pct(m.borrowApy)} → ${pct(m.expectedApy)} ${m.txHash}`;
  });
  return `${head}: ${parts.join(' | ') || 'no targeted markets'}`;
}
