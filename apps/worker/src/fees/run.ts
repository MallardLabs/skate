import { accountFactoryAbi, checkpointTx, deployments, morphoAbi, type SkateDeployment } from '@skate/sdk';
import { createWalletClient, getAbiItem, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';
import { keeperStore, type KeeperStore } from '../state';

/**
 * Fee checkpoints: debt repaid straight on Morpho, outside a skate9 account, keeps owing skate9's fee until the account
 * records it (SkateAccount.checkpoint). Every minute this finds Morpho repayments into a skate9 account made by anyone
 * but the account itself, and checkpoints that market right away, so the fee stops counting the repaid debt within a
 * minute. Gentle trims also repay on the account's behalf, but they take collateral too and are charged fairly as is,
 * so their contracts are skipped.
 *
 * The cursor (last block scanned) and the pairs whose checkpoint failed live in the KEEPER KV namespace. Failed pairs
 * are queued before the cursor moves, retried first on every run, and dropped once they succeed or are a week old.
 * With KV the scan walks forward MAX_RANGE blocks a run, so an outage is caught up rather than skipped. Without KV it
 * falls back to the cache, which can forget: then it scans the last FIRST_RANGE blocks and skips past MAX_RANGE.
 */

const CHAIN_ID = robinhoodTestnet.id;
const RECEIPT_TIMEOUT_MS = 20_000;
export const LAST_BLOCK_KEY = 'fees:lastBlock:v1';
export const RETRY_KEY = 'fees:retry:v1';
/** Robinhood Chain makes about 10 blocks a second: two minutes when there's no saved block, half an hour at most. */
const FIRST_RANGE = 1_200n;
export const MAX_RANGE = 18_000n;
/** A failed pair is retried for a week, then dropped. */
export const RETRY_MAX_AGE_MS = 7 * 86_400_000;
/** At most this many queued pairs; past it the oldest go first. */
const RETRY_MAX = 1_000;
/**
 * With KV, the cursor is written when a scanned range had repayments to checkpoint, or once it trails by this many
 * blocks (about ten minutes). A range left unwritten had nothing in it, so scanning it again sends nothing, and KV
 * takes a few hundred writes a day instead of one a minute.
 */
const CURSOR_EVERY = 6_000n;
/** Stop sending this long into a run; the rest are queued for the next one. */
const RUN_BUDGET_MS = 20_000;
const REPAY = getAbiItem({ abi: morphoAbi, name: 'Repay' });

export interface FeeCheckpointAction {
  account: Address;
  symbol: string;
  action: 'checkpointed' | 'failed' | 'dropped';
  txHash?: Hex;
  reason?: string;
}

/** A pair whose checkpoint failed or wasn't reached, and when it was first queued (unix ms). */
export interface FeeRetry {
  account: Address;
  id: Hex;
  since: number;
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
    due.set(pairKey(onBehalf, id), { account: onBehalf, id });
  }
  return [...due.values()];
}

const pairKey = (account: Address, id: Hex) => `${account.toLowerCase()}:${id.toLowerCase()}`;

/** The chain side of a fee run (the real one is in runFeeCheckpoints; tests pass a fake). */
export interface FeeChain {
  latestBlock(): Promise<bigint>;
  repays(fromBlock: bigint, toBlock: bigint): Promise<{ id?: Hex; caller?: Address; onBehalf?: Address }[]>;
  trimmers(): Promise<readonly Address[]>;
  /** The market's symbol, or null for a market this deployment doesn't list (never checkpointed). */
  symbolOf(id: Hex): string | null;
  /** Checkpoints the pair; null when `account` isn't a skate9 account. Throws when the transaction fails. */
  checkpoint(account: Address, id: Hex): Promise<Hex | null>;
}

export interface FeeScanOptions {
  now?: () => number;
  budgetMs?: number;
}

/** One fee run: queued retries first, then the new blocks' repayments; failures are queued before the cursor moves. */
export async function scanFeeCheckpoints(store: KeeperStore, chain: FeeChain, opts: FeeScanOptions = {}): Promise<FeeCheckpointAction[]> {
  const now = opts.now ?? Date.now;
  const budgetMs = opts.budgetMs ?? RUN_BUDGET_MS;
  const started = now();

  const queued = (await store.get<FeeRetry[]>(RETRY_KEY)) ?? [];
  const latest = await chain.latestBlock();
  const saved = await store.get<string>(LAST_BLOCK_KEY);
  let from = saved ? BigInt(saved) + 1n : latest - FIRST_RANGE;
  // Without KV a lost cursor is normal, so jump to the recent window as before; with KV, walk forward.
  if (!store.durable && latest - from > MAX_RANGE) from = latest - MAX_RANGE;
  const to = store.durable && latest - from >= MAX_RANGE ? from + MAX_RANGE - 1n : latest;

  const work: FeeRetry[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(queued) ? queued : []) {
    if (!r?.account || !r.id || seen.has(pairKey(r.account, r.id))) continue;
    seen.add(pairKey(r.account, r.id));
    work.push(r);
  }
  let found = false;
  if (from <= to) {
    const [logs, trimmers] = await Promise.all([chain.repays(from, to), chain.trimmers()]);
    const due = dueCheckpoints(logs, trimmers);
    found = due.length > 0;
    for (const p of due) {
      if (seen.has(pairKey(p.account, p.id))) continue;
      seen.add(pairKey(p.account, p.id));
      work.push({ ...p, since: started });
    }
  }

  const actions: FeeCheckpointAction[] = [];
  const keep: FeeRetry[] = [];
  for (const pair of work) {
    const symbol = chain.symbolOf(pair.id);
    if (symbol === null) continue;
    if (started - pair.since > RETRY_MAX_AGE_MS) {
      actions.push({ account: pair.account, symbol, action: 'dropped', reason: 'retried for a week' });
      continue;
    }
    if (now() - started > budgetMs) {
      keep.push(pair); // next run
      continue;
    }
    try {
      const txHash = await chain.checkpoint(pair.account, pair.id);
      if (txHash) actions.push({ account: pair.account, symbol, action: 'checkpointed', txHash });
    } catch (err) {
      actions.push({ account: pair.account, symbol, action: 'failed', reason: shortError(err) });
      keep.push(pair);
    }
  }

  // Queue failures first: if that write throws, the cursor stays put and the blocks are scanned again.
  keep.sort((a, b) => a.since - b.since);
  const kept = keep.slice(-RETRY_MAX);
  if (JSON.stringify(kept) !== JSON.stringify(queued)) await store.put(RETRY_KEY, kept);
  const trailing = !saved || to - BigInt(saved) >= CURSOR_EVERY;
  if (from <= to && (found || trailing || !store.durable)) await store.put(LAST_BLOCK_KEY, to.toString());
  return actions;
}

export async function runFeeCheckpoints(env: Env): Promise<FeeCheckpointAction[]> {
  const d: SkateDeployment | undefined = deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = privateKeyToAccount(pk);
  const client = testnetClient(env) as PublicClient;
  const wallet = createWalletClient({ account: keeper, chain: robinhoodTestnet, transport: testnetTransport(env) });
  const factory = d.accounts.factory;
  const marketOf = (id: Hex) => d.markets.find((m) => m.id.toLowerCase() === id.toLowerCase());

  const chain: FeeChain = {
    latestBlock: () => client.getBlockNumber(),
    repays: async (fromBlock, toBlock) =>
      (await client.getLogs({ address: d.morpho, event: REPAY, fromBlock, toBlock })).map((l) => l.args),
    trimmers: () =>
      Promise.all(
        d.markets.map((m) => client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'preLiquidationOf', args: [m.id] })),
      ),
    symbolOf: (id) => marketOf(id)?.symbol ?? null,
    async checkpoint(account, id) {
      const market = marketOf(id)!;
      const isAccount = await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'isAccount', args: [account] });
      if (!isAccount) return null;
      const tx = checkpointTx(account, market);
      const gas = ((await client.estimateGas({ account: keeper.address, to: tx.to, data: tx.data })) * 13n) / 10n;
      const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      if (receipt.status !== 'success') throw new Error(`tx ${hash} reverted`);
      return hash;
    },
  };

  const actions = await scanFeeCheckpoints(keeperStore(env), chain);
  if (actions.length) {
    console.log(`[fees] ${actions.map((a) => `${a.symbol} ${a.account.slice(0, 8)} ${a.action}${a.reason ? ` (${a.reason})` : ''}`).join(' | ')}`);
  }
  return actions;
}
