import type { SkateDeployment } from '@skate/sdk';
import { encodeFunctionData, maxUint256, type Hex } from 'viem';
import { cacheGet, cachePut } from '../cache';
import type { Env } from '../env';
import { errorMessage } from '../http';
import { shortError } from '../keeper/chain';
import { keeperAccount, normalizePrivateKey, signingSender } from '../keeper/run';
import { receiptWait } from '../keeper/send';
import type { RateMove, RatesRunSummary } from '../types';
import { readRates, ratesDeployment } from './chain';
import { ERC20_ABI, MORPHO_RATES_ABI, rampUtilization, rateTargets, targetFor, type RateTargets } from './config';
import { decideRateMove } from './decide';

const LAST_RUN_KEY = 'rates:lastRun:v1';
const RECEIPT_TIMEOUT_MS = 20_000;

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
 * sent in sequence. Runs after the price keeper with the same key; everything it reads is re-read each run, so a run
 * that fails part-way is simply finished by the next one.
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
  try {
    targets = rateTargets(env);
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
  try {
    const [mined, pending] = await Promise.all([
      client.getTransactionCount({ address: account.address, blockTag: 'latest' }),
      client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    ]);
    if (pending > mined) return finish(account.address, [], 'keeper has unconfirmed transactions; waiting for the next run');
    snap = await readRates(client, d, targets, account.address, ramp);
  } catch (err) {
    return finish(account.address, [], `testnet RPC unavailable: ${shortError(err)}`);
  }
  let usdgLeft = snap.keeperUsdg;
  let allowance = snap.keeperAllowance;
  const moves: RateMove[] = snap.failed
    .filter((symbol) => targetFor(targets!, symbol) !== null)
    .map((market) => ({ market, action: 'failed', error: 'market unreadable' }));

  const confirmed = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
    if (receipt.status !== 'success') throw new Error(`tx ${hash} reverted`);
  };

  for (const s of snap.markets) {
    if (s.targetApy === null) continue;
    const market = s.market.symbol;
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

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

export function formatRates(s: RatesRunSummary): string {
  const head = `[rates] ${s.keeper ?? 'no key'} ${s.durationMs}ms`;
  if (s.error) return `${head}: ${s.error}`;
  const parts = s.moves.map((m) => {
    if (m.action === 'hold') return `${m.market} hold at ${pct(m.borrowApy)} (${m.reason})`;
    if (m.action === 'failed') return `${m.market} FAILED (${m.error})`;
    return `${m.market} ${m.action} ${m.amount.toFixed(0)} USDG ${pct(m.borrowApy)} → ${pct(m.expectedApy)} ${m.txHash}`;
  });
  return `${head}: ${parts.join(' | ') || 'no targeted markets'}`;
}
