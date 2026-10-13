import type { SkateDeployment } from '@skate/sdk';
import { createWalletClient, maxUint256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import { cacheGet, cachePut } from '../cache';
import type { Env } from '../env';
import { errorMessage } from '../http';
import { shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';
import type { RateMove, RatesRunSummary } from '../types';
import { readRates, ratesDeployment } from './chain';
import { ERC20_ABI, MORPHO_RATES_ABI, rampUtilization, rateTargets, type RateTargets } from './config';
import { decideRateMove } from './decide';

const LAST_RUN_KEY = 'rates:lastRun:v1';
const RECEIPT_TIMEOUT_MS = 20_000;

let lastRun: RatesRunSummary | null = null;

export async function getLastRatesRun(): Promise<RatesRunSummary | null> {
  const cachedRun = await cacheGet<RatesRunSummary>(LAST_RUN_KEY);
  if (cachedRun && (!lastRun || cachedRun.startedAt >= lastRun.startedAt)) return cachedRun;
  return lastRun;
}

const usdg = (raw: bigint) => Number(raw) / 1e6;

/**
 * The rate keeper's step: for each market in RATE_TARGETS, borrow or repay USDG from the keeper's own position
 * (SetupRateKeeper gives it collateral) so the borrow APY sits on the target. One transaction per market at most,
 * sent in sequence. Runs after the price keeper with the same key; everything it reads is re-read each run, so a run
 * that fails part-way is simply finished by the next one.
 * @param opts.deployment Overrides the SDK's testnet deployment (tests, forks).
 */
export async function runRates(env: Env, opts: { deployment?: SkateDeployment | null } = {}): Promise<RatesRunSummary> {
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
  const account = privateKeyToAccount(pk);
  const d = opts.deployment === undefined ? ratesDeployment() : opts.deployment;
  if (!d) return finish(account.address, [], 'no testnet deployment in @skate/sdk yet (MigrateToUniswap, then sync-deployments)');

  const client = testnetClient(env);
  const wallet = createWalletClient({ account, chain: robinhoodTestnet, transport: testnetTransport(env) });

  // A transaction still pending (an earlier move, or a price keeper receipt that timed out) means the state read below
  // may be about to change. Moving on top of it could double a move, so wait for the next run.
  const [mined, pending] = await Promise.all([
    client.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
  ]);
  if (pending > mined) return finish(account.address, [], 'keeper has unconfirmed transactions; waiting for the next run');

  const ramp = rampUtilization(env);
  const snap = await readRates(client, d, targets, account.address, ramp);
  let usdgLeft = snap.keeperUsdg;
  let allowance = snap.keeperAllowance;
  let nonce = pending;
  const moves: RateMove[] = [];

  const send = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
    if (receipt.status !== 'success') throw new Error(`tx ${hash} reverted`);
  };

  for (const s of snap.markets) {
    if (s.targetApy === null) continue;
    const market = s.market.symbol;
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
    try {
      let hash: Hex;
      if (decision.action === 'borrow') {
        hash = await wallet.writeContract({
          address: d.morpho,
          abi: MORPHO_RATES_ABI,
          functionName: 'borrow',
          args: [s.market.params, decision.amount, 0n, account.address, account.address],
          nonce,
        });
      } else {
        if (allowance < decision.amount) {
          const approval = await wallet.writeContract({
            address: d.usdg,
            abi: ERC20_ABI,
            functionName: 'approve',
            args: [d.morpho, maxUint256],
            nonce: nonce++,
          });
          await send(approval);
          allowance = maxUint256;
        }
        // Clearing the whole debt goes by shares (no dust left), when the keeper can cover a little interest on top.
        const all = decision.amount >= s.keeperDebt && usdgLeft > s.keeperDebt + s.keeperDebt / 1000n;
        hash = await wallet.writeContract({
          address: d.morpho,
          abi: MORPHO_RATES_ABI,
          functionName: 'repay',
          args: [s.market.params, all ? 0n : decision.amount, all ? s.keeperBorrowShares : 0n, account.address, '0x'],
          nonce,
        });
      }
      nonce++;
      await send(hash);
      usdgLeft = decision.action === 'borrow' ? usdgLeft + decision.amount : usdgLeft - decision.amount;
      moves.push({
        market,
        action: decision.action,
        amount: usdg(decision.amount),
        txHash: hash,
        borrowApy: decision.borrowApy,
        expectedApy: decision.expectedApy,
      });
    } catch (err) {
      moves.push({ market, action: 'failed', error: shortError(err) });
      nonce = await client.getTransactionCount({ address: account.address, blockTag: 'pending' });
    }
  }

  return finish(account.address, moves);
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
