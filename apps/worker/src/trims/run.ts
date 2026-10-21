import {
  accountAbi,
  accountFactoryAbi,
  deployments,
  morphoAbi,
  planTrim,
  preLiquidationAbi,
  readMarketSnapshot,
  toAssetsUp,
  tokenAbi,
  type MarketSnapshot,
  type SkateDeployment,
  type TrimPlan,
} from '@skate/sdk';
import { createWalletClient, encodeFunctionData, maxUint256, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { normalizePrivateKey } from '../keeper/run';
import { keeperStore, nextStart, pageOrder, rotateStart } from '../state';
import { redeemAllShares } from '../vaults/run';

/**
 * Gentle trimmer: every minute, find skate9 accounts inside a market's trim band (past where trims start, short of
 * Morpho's liquidation line) and trim each one through the market's PreLiquidation contract: repay the slice it
 * allows and take that much collateral plus its small fee. One trim per position per run, so a position that keeps
 * sliding is trimmed step by step. The keeper pays in USDG; on testnet it keeps the collateral it takes, except a
 * vault market's (spUSDG), which it redeems from the vault for USDG again, as there is no pool to sell it in (when
 * the vault is short of idle USDG, it keeps the shares and tries again next run).
 *
 * Accounts are read a page at a time, with every trimmable market's positions for the page in one multicall. A run
 * stops starting pages and trims after RUN_BUDGET_MS, and the first page rotates between runs (cursor in KEEPER KV
 * when bound), so a large set of empty accounts can't hold up the rest of the cron or starve the accounts after
 * them. Trims are sent back to back and their receipts awaited together, never longer than the budget's remainder.
 * A position is skipped when its account has trims off or hasn't authorized the market's PreLiquidation, and when its
 * trim would seize nothing (dust). Accounts on the previous skate9 version are scanned too until their owners move them.
 */

const CHAIN_ID = robinhoodTestnet.id;
const RECEIPT_TIMEOUT_MS = 20_000;
/** Accounts per page. */
const PAGE = 250;
/** Stop starting pages and trims this long into a run. */
const RUN_BUDGET_MS = 20_000;
/** Receipts get at least this long, even when the budget is spent. */
const MIN_RECEIPT_WAIT_MS = 5_000;
const START_KEY = 'trims:startPage:v1';
/** Multicall calldata per eth_call: a few hundred reads to a subrequest. */
const MULTICALL_BYTES = 32_768;

/** The previous account factory listed every account in one call. */
const previousFactoryAbi = parseAbi(['function allAccounts() view returns (address[])']);

export interface TrimAction {
  account: Address;
  symbol: string;
  action: 'trimmed' | 'failed' | 'short';
  repaid?: string;
  txHash?: Hex;
  reason?: string;
}

export type TrimSnap = MarketSnapshot & { trims: NonNullable<MarketSnapshot['trims']> };

export async function runTrims(env: Env): Promise<TrimAction[]> {
  const d: SkateDeployment | undefined = deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = privateKeyToAccount(pk);
  const client = testnetClient(env) as PublicClient;
  const wallet = createWalletClient({ account: keeper, chain: robinhoodTestnet, transport: testnetTransport(env) });
  const started = Date.now();
  const overBudget = () => Date.now() - started > RUN_BUDGET_MS;
  const factory = d.accounts.factory;

  const [count, previous, allSnaps] = await Promise.all([
    client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'accountCount' }),
    d.previousAccounts
      ? client
          .readContract({ address: d.previousAccounts.factory, abi: previousFactoryAbi, functionName: 'allAccounts' })
          .catch(() => [] as readonly Address[])
      : Promise.resolve([] as readonly Address[]),
    Promise.all(d.markets.map((m) => readMarketSnapshot(client, d, m))),
  ]);
  const snaps = allSnaps.filter((s): s is TrimSnap => !!s.trims);
  // Pages on the current factory first, then the previous version's accounts in pages of the same size.
  const currentPages = Math.ceil(Number(count) / PAGE);
  const pages = currentPages + Math.ceil(previous.length / PAGE);
  if (pages === 0 || snaps.length === 0) return [];
  const readPage = async (page: number): Promise<readonly Address[]> =>
    page < currentPages
      ? client.readContract({ address: factory, abi: accountFactoryAbi, functionName: 'accountsPage', args: [BigInt(page * PAGE), BigInt(PAGE)] })
      : previous.slice((page - currentPages) * PAGE, (page - currentPages + 1) * PAGE);

  const store = keeperStore(env);
  const saved = await store.get<number>(START_KEY);
  const first = rotateStart(saved, pages);
  const actions: TrimAction[] = [];
  const sent: { index: number; hash: Hex }[] = [];
  let balance: bigint | null = null;
  const approved = new Set<Address>();
  const send = keeperSender(client, keeper.address, (tx) => wallet.sendTransaction(tx));
  let stoppedAt: number | null = null;

  scan: for (const page of pageOrder(first, pages)) {
    if (overBudget()) {
      stoppedAt = page;
      break;
    }
    let accounts: readonly Address[];
    let positions: Awaited<ReturnType<typeof readPositions>>;
    try {
      accounts = await readPage(page);
      positions = await readPositions(client, d, snaps, accounts);
    } catch (err) {
      console.error(`[trims] page ${page} unreadable:`, shortError(err));
      continue;
    }
    const planned = planPage(snaps, accounts, positions);
    let allowed: boolean[];
    try {
      allowed = await readTrimsAllowed(client, d, planned);
    } catch (err) {
      console.error(`[trims] page ${page} authorizations unreadable:`, shortError(err));
      continue;
    }
    for (const [t, { snap, account, plan }] of planned.entries()) {
      // Trims off, or the market's PreLiquidation not authorized yet (a new one waits for syncTrims): it would revert.
      if (!allowed[t]) continue;
      const symbol = snap.market.symbol;
      const pl = snap.trims.address;
      if (overBudget()) {
        stoppedAt = page;
        break scan;
      }
      try {
        balance ??= await client.readContract({ address: d.usdg, abi: tokenAbi, functionName: 'balanceOf', args: [keeper.address] });
        if (balance < plan.repaidAssets) {
          actions.push({ account, symbol, action: 'short', reason: 'keeper needs USDG' });
          continue;
        }
        if (!approved.has(pl)) {
          const allowance = await client.readContract({ address: d.usdg, abi: tokenAbi, functionName: 'allowance', args: [keeper.address, pl] });
          if (allowance < maxUint256 / 2n) {
            // Once per market, ever: wait for it, since the trim's gas estimate needs it in place.
            const hash = await send(d.usdg, encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [pl, maxUint256] }));
            await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
          }
          approved.add(pl);
        }
        const hash = await send(pl, encodeFunctionData({ abi: preLiquidationAbi, functionName: 'preLiquidate', args: [account, 0n, plan.repaidShares, '0x'] }));
        balance -= plan.repaidAssets;
        sent.push({ index: actions.length, hash });
        actions.push({ account, symbol, action: 'trimmed', repaid: (Number(plan.repaidAssets) / 1e6).toFixed(2), txHash: hash });
      } catch (err) {
        actions.push({ account, symbol, action: 'failed', reason: shortError(err) });
      }
    }
  }

  // Receipts together, for whatever the budget has left (at least MIN_RECEIPT_WAIT_MS).
  const timeout = Math.min(RECEIPT_TIMEOUT_MS, Math.max(MIN_RECEIPT_WAIT_MS, RUN_BUDGET_MS - (Date.now() - started)));
  await Promise.all(
    sent.map(async ({ index, hash }) => {
      const a = actions[index]!;
      try {
        const receipt = await client.waitForTransactionReceipt({ hash, timeout });
        if (receipt.status !== 'success') actions[index] = { account: a.account, symbol: a.symbol, action: 'failed', reason: `tx ${hash} reverted` };
      } catch (err) {
        actions[index] = { account: a.account, symbol: a.symbol, action: 'failed', txHash: hash, reason: `no receipt yet: ${shortError(err)}` };
      }
    }),
  );

  // A vault market's trimmed collateral goes back into USDG through its vault, ready for the next trim. Whatever is
  // still held (Spark's vault short of idle USDG, or a failed redeem) is tried again every run; it never fails one.
  for (const snap of snaps.filter((s) => s.market.vault)) {
    const symbol = snap.market.symbol;
    try {
      const r = await redeemAllShares(client, wallet, snap.market.collateral.address, keeper.address);
      if (r.action === 'short') {
        console.error(`[trims] ${symbol}: vault has ${r.idle} USDG idle, short of the ${r.needed} the keeper's shares are worth; retrying next run`);
      } else if (r.action === 'sent') {
        const receipt = await client.waitForTransactionReceipt({ hash: r.hash, timeout: MIN_RECEIPT_WAIT_MS });
        if (receipt.status !== 'success') console.error(`[trims] ${symbol}: redeem ${r.hash} reverted; retrying next run`);
      }
    } catch (err) {
      console.error(`[trims] ${symbol}: redeem failed (${shortError(err)}); retrying next run`);
    }
  }

  const next = nextStart(first, stoppedAt, pages);
  if (next !== (saved ?? 0)) await store.put(START_KEY, next);
  if (stoppedAt !== null) console.log(`[trims] budget spent on page ${stoppedAt + 1}/${pages}`);
  if (actions.length) {
    console.log(
      `[trims] ${actions.map((a) => `${a.symbol} ${a.account.slice(0, 8)} ${a.action}${a.repaid ? ` ${a.repaid} USDG` : ''}${a.reason ? ` (${a.reason})` : ''}`).join(' | ')}`,
    );
  }
  return actions;
}

/** Every trimmable market's position for every account on the page, in one multicall (market-major order). */
function readPositions(client: PublicClient, d: SkateDeployment, snaps: readonly TrimSnap[], accounts: readonly Address[]) {
  return client.multicall({
    contracts: snaps.flatMap((snap) =>
      accounts.map((a) => ({ address: d.morpho, abi: morphoAbi, functionName: 'position', args: [snap.market.id, a] }) as const),
    ),
    allowFailure: true,
    batchSize: MULTICALL_BYTES,
  });
}

/** The page's trims, market by market. A dust trim seizes nothing, which Morpho refuses, so it's left out. */
export function planPage(
  snaps: readonly TrimSnap[],
  accounts: readonly Address[],
  positions: readonly ({ status: 'success'; result: readonly [bigint, bigint, bigint] } | { status: 'failure' } | undefined)[],
): { snap: TrimSnap; account: Address; plan: TrimPlan }[] {
  const planned: { snap: TrimSnap; account: Address; plan: TrimPlan }[] = [];
  for (const [s, snap] of snaps.entries()) {
    for (const [i, account] of accounts.entries()) {
      const r = positions[s * accounts.length + i];
      if (!r || r.status !== 'success') continue;
      const [, borrowShares, collateral] = r.result;
      if (borrowShares === 0n) continue;
      const plan = planTrim(snap, {
        collateral,
        borrowShares,
        debt: toAssetsUp(borrowShares, snap.state.totalBorrowAssets, snap.state.totalBorrowShares),
      });
      if (plan && plan.seized > 0n) planned.push({ snap, account, plan });
    }
  }
  return planned;
}

/**
 * Whether each planned trim can go through: the account has its market's PreLiquidation authorized on Morpho and
 * trims on (`trimsOff`, which accounts without it defer to the authorization on), in one multicall. A failed
 * authorization read skips the trim this run.
 */
export async function readTrimsAllowed(
  client: Pick<PublicClient, 'multicall'>,
  d: Pick<SkateDeployment, 'morpho'>,
  planned: readonly { snap: Pick<TrimSnap, 'market' | 'trims'>; account: Address }[],
): Promise<boolean[]> {
  if (planned.length === 0) return [];
  const results = await client.multicall({
    contracts: planned.flatMap(({ snap, account }) => [
      { address: d.morpho, abi: morphoAbi, functionName: 'isAuthorized', args: [account, snap.trims.address] } as const,
      { address: account, abi: accountAbi, functionName: 'trimsOff', args: [snap.market.id] } as const,
    ]),
    allowFailure: true,
    batchSize: MULTICALL_BYTES,
  });
  return planned.map((_, t) => {
    const authorized = results[2 * t];
    const off = results[2 * t + 1];
    return authorized?.status === 'success' && authorized.result === true && !(off?.status === 'success' && off.result === true);
  });
}

/**
 * Sends from the keeper back to back, counting its nonce here. Each send's gas estimate runs first, so one that would
 * revert never reaches the chain and leaves the count alone; only a failed send makes the next resync from the chain.
 */
export function keeperSender(
  client: Pick<PublicClient, 'estimateGas' | 'getTransactionCount'>,
  from: Address,
  sendTransaction: (tx: { to: Address; data: Hex; gas: bigint; nonce: number }) => Promise<Hex>,
): (to: Address, data: Hex) => Promise<Hex> {
  let nonce: number | null = null;
  return async (to, data) => {
    const gas = await client.estimateGas({ account: from, to, data });
    nonce ??= await client.getTransactionCount({ address: from, blockTag: 'pending' });
    try {
      const hash = await sendTransaction({ to, data, gas, nonce });
      nonce++;
      return hash;
    } catch (err) {
      nonce = null;
      throw err;
    }
  };
}
