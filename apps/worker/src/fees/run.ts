import { accountFactoryAbi, checkpointTx, deployments, morphoAbi, type SkateDeployment } from '@skate/sdk';
import { createWalletClient, getAbiItem, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import { cacheGet, cachePut } from '../cache';
import type { Env } from '../env';
import { shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';

/**
 * Fee checkpoints: debt repaid straight on Morpho, outside a skate9 account, keeps owing skate9's fee until the account
 * records it (SkateAccount.checkpoint). Every minute this finds Morpho repayments into a skate9 account made by anyone
 * but the account itself, and checkpoints that market right away, so the fee stops counting the repaid debt within a
 * minute. Gentle trims also repay on the account's behalf, but they take collateral too and are charged fairly as is,
 * so their contracts are skipped. Scans from the last block it saw, at most MAX_RANGE blocks a run.
 */

const CHAIN_ID = robinhoodTestnet.id;
const RECEIPT_TIMEOUT_MS = 20_000;
const LAST_BLOCK_KEY = 'fees:lastBlock:v1';
/** Robinhood Chain makes about 10 blocks a second: two minutes when there's no saved block, half an hour at most. */
const FIRST_RANGE = 1_200n;
const MAX_RANGE = 18_000n;
const REPAY = getAbiItem({ abi: morphoAbi, name: 'Repay' });

export interface FeeCheckpointAction {
  account: Address;
  symbol: string;
  action: 'checkpointed' | 'failed';
  txHash?: Hex;
  reason?: string;
}

/**
 * The (account, market) pairs to checkpoint, once each: repayments made on an account's behalf by anyone but the
 * account itself and the trim contracts in `trimmers`. Whether `account` is a skate9 account is checked on-chain.
 */
export function dueCheckpoints(
  repays: readonly { id?: Hex; caller?: Address; onBehalf?: Address }[],
  trimmers: readonly Address[],
): { account: Address; id: Hex }[] {
  const skip = new Set(trimmers.map((a) => a.toLowerCase()));
  const due = new Map<string, { account: Address; id: Hex }>();
  for (const { id, caller, onBehalf } of repays) {
    if (!id || !caller || !onBehalf) continue;
    if (caller.toLowerCase() === onBehalf.toLowerCase() || skip.has(caller.toLowerCase())) continue;
    due.set(`${onBehalf.toLowerCase()}:${id.toLowerCase()}`, { account: onBehalf, id });
  }
  return [...due.values()];
}

export async function runFeeCheckpoints(env: Env): Promise<FeeCheckpointAction[]> {
  const d: SkateDeployment | undefined = deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = privateKeyToAccount(pk);
  const client = testnetClient(env) as PublicClient;
  const wallet = createWalletClient({ account: keeper, chain: robinhoodTestnet, transport: testnetTransport(env) });
  const factory = d.accounts.factory;

  const latest = await client.getBlockNumber();
  const saved = await cacheGet<string>(LAST_BLOCK_KEY);
  let from = saved ? BigInt(saved) + 1n : latest - FIRST_RANGE;
  if (latest - from > MAX_RANGE) from = latest - MAX_RANGE;
  if (from > latest) return [];

  const [logs, trimmers] = await Promise.all([
    client.getLogs({ address: d.morpho, event: REPAY, fromBlock: from, toBlock: latest }),
    Promise.all(
      d.markets.map((m) => client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'preLiquidationOf', args: [m.id] })),
    ),
  ]);
  const actions: FeeCheckpointAction[] = [];
  for (const { account, id } of dueCheckpoints(logs.map((l) => l.args), trimmers)) {
    const market = d.markets.find((m) => m.id.toLowerCase() === id.toLowerCase());
    if (!market) continue;
    try {
      const isAccount = await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'isAccount', args: [account] });
      if (!isAccount) continue;
      const tx = checkpointTx(account, market);
      const gas = ((await client.estimateGas({ account: keeper.address, to: tx.to, data: tx.data })) * 13n) / 10n;
      const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      if (receipt.status !== 'success') throw new Error(`tx ${hash} reverted`);
      actions.push({ account, symbol: market.symbol, action: 'checkpointed', txHash: hash });
    } catch (err) {
      actions.push({ account, symbol: market.symbol, action: 'failed', reason: shortError(err) });
    }
  }
  await cachePut(LAST_BLOCK_KEY, latest.toString(), 7 * 86_400);
  if (actions.length) {
    console.log(`[fees] ${actions.map((a) => `${a.symbol} ${a.account.slice(0, 8)} ${a.action}${a.reason ? ` (${a.reason})` : ''}`).join(' | ')}`);
  }
  return actions;
}
