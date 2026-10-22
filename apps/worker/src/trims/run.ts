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
import { encodeFunctionData, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { shortError } from '../keeper/chain';
import { keeperAccount, normalizePrivateKey, signingSender } from '../keeper/run';
import type { Sender } from '../keeper/send';
import { keeperStore, nextStart, pageOrder, rotateStart, type KeeperStore } from '../state';
import { redeemAllShares } from '../vaults/run';
import {
  discoverBorrowers,
  loadIndex,
  PAGE,
  pageAt,
  readFactoryCounts,
  saveIndex,
  totalPages,
  trimFactories,
  withDebt,
} from './accounts';

/**
 * Gentle trimmer: every minute, find skate9 accounts inside a market's trim band (past where trims start, short of
 * Morpho's liquidation line) and trim each one through the market's PreLiquidation contract: repay the slice it
 * allows and take that much collateral plus its small fee. One trim per position per run, so a position that keeps
 * sliding is trimmed step by step. The keeper pays in USDG; on testnet it keeps the collateral it takes, except a
 * vault market's (spUSDG), which it redeems from the vault for USDG again, as there is no pool to sell it in (when
 * the vault is short of idle USDG, it keeps the shares and tries again next run).
 *
 * Only the trim contract the deployment pins for a market is ever approved or called, and only for what the run's
 * trims repay; an allowance the keeper once gave any other contract is revoked. Everything is read from the RPC the
 * keeper signs from (keeper/chain.ts signingClient). A market whose snapshot fails, whose trims can't be read or
 * aren't the pinned contract, or whose price its issuer paused, is left out; the others go on.
 *
 * Which accounts it reads (./accounts.ts): every run, each borrower in its index, which it builds from Morpho's Borrow
 * logs on the deployment's markets (kept to accounts a known factory made); then a few pages of every account of the
 * current factory, the previous one and older ones from v5 on, as a background rotation that also finds borrowers
 * from before the logs it read. Anyone can create accounts, so walking them all every run would let empty ones slow
 * the trims down; a page that can't be read is read again next run. Every market's positions for a group of
 * accounts come in one multicall. A run stops reading after SCAN_BUDGET_MS and sending after RUN_BUDGET_MS (cursor
 * and index in KEEPER KV when bound). Trims are sent back to back and their receipts awaited together, never longer
 * than the budget's remainder. A position is skipped when its account has trims off or hasn't authorized the market's
 * PreLiquidation, and when its trim would seize nothing (dust).
 */

const CHAIN_ID = robinhoodTestnet.id;
const RECEIPT_TIMEOUT_MS = 20_000;
/** Pages of every account the background rotation reads a run, after the known borrowers. */
const ROTATION_PAGES = 4;
/** Stop reading pages this long into a run, leaving the rest of the budget for sending. */
const SCAN_BUDGET_MS = 12_000;
/** Stop sending trims this long into a run. */
const RUN_BUDGET_MS = 20_000;
/** Receipts get at least this long, even when the budget is spent. */
const MIN_RECEIPT_WAIT_MS = 5_000;
const START_KEY = 'trims:startPage:v1';
/** Multicall calldata per eth_call: a few hundred reads to a subrequest. */
const MULTICALL_BYTES = 32_768;
/**
 * A trim repays a little more than planned when interest accrues between the plan and its block: the approval covers
 * the run's planned repayments plus this much (bps).
 */
const APPROVAL_SLACK_BPS = 10n;

export interface TrimAction {
  account: Address;
  symbol: string;
  action: 'trimmed' | 'failed' | 'short';
  repaid?: string;
  txHash?: Hex;
  reason?: string;
}

export type TrimSnap = MarketSnapshot & { trims: NonNullable<MarketSnapshot['trims']> };

export interface TrimsOptions {
  /** Overrides the SDK's testnet deployment (tests). */
  deployment?: SkateDeployment;
  /** Unix ms the minute's whole chain must be done by: the run's budgets end no later. */
  deadline?: number;
}

/**
 * Why a market can't be trimmed this run, or null when it can. Only the trim contract the deployment pins is trusted:
 * the keeper approves and calls what it trims through.
 */
export function trimSkipReason(snap: Pick<MarketSnapshot, 'market' | 'trims' | 'trimsUnknown' | 'openCheck'>): string | null {
  if (snap.trimsUnknown) return 'trims unknown';
  if (!snap.trims) return 'no trims';
  const pin = snap.market.preLiquidation;
  if (!pin || snap.trims.address.toLowerCase() !== pin.toLowerCase()) return 'trim contract not pinned';
  // While the issuer pauses its price the oracle is frozen: a trim would take collateral at a stale price.
  if (snap.openCheck === 'paused') return 'price paused';
  return null;
}

export async function runTrims(env: Env, opts: TrimsOptions = {}): Promise<TrimAction[]> {
  const d: SkateDeployment | undefined = opts.deployment ?? deployments[CHAIN_ID];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return [];
  const keeper = keeperAccount(pk);
  const { client, send } = signingSender(env, keeper);
  const started = Date.now();
  const end = Math.min(started + RUN_BUDGET_MS, opts.deadline ?? Infinity);
  const scanEnd = Math.min(started + SCAN_BUDGET_MS, end);
  const store = keeperStore(env);
  const factories = trimFactories(d);

  const [counts, read, index, head] = await Promise.all([
    readFactoryCounts(client, factories).catch((err) => {
      console.error('[trims] factories unreadable:', shortError(err));
      return factories.map(() => null);
    }),
    readSnapshots(client, d),
    loadIndex(store, d),
    client.getBlockNumber(),
  ]);
  const snaps = read.snaps.filter((s): s is TrimSnap => {
    const reason = trimSkipReason(s);
    if (reason && reason !== 'no trims') console.warn(`[trims] ${s.market.symbol} left out: ${reason}`);
    return reason === null;
  });
  // Each market's trimmable snapshot, in the deployment's order (null where it can't be trimmed this run).
  const bySnap = new Map(snaps.map((s) => [s.market.id.toLowerCase(), s]));
  const marketSnaps = d.markets.map((m) => bySnap.get(m.id.toLowerCase()) ?? null);
  const actions: TrimAction[] = [];
  const sent: { index: number; hash: Hex }[] = [];

  // Allowances the keeper gave contracts no market pins (an older trim contract, or one a lying RPC named once).
  await revokeUnpinned(client, send, d, keeper.address, store, end).catch((err) => console.error('[trims] approvals unreadable:', shortError(err)));

  // New borrowers since the last run, from Morpho's Borrow logs.
  const blockBefore = index.block;
  let indexChanged = false;
  try {
    indexChanged = (await discoverBorrowers(client, d, factories, index, head, scanEnd)) > 0;
  } catch (err) {
    console.error('[trims] borrow logs unreadable:', shortError(err));
  }

  // Every known borrower, every run. One whose debt is gone everywhere leaves the index.
  const planned: Planned[] = [];
  const known = Object.keys(index.accounts) as Address[];
  for (let i = 0; i < known.length; i += PAGE) {
    if (Date.now() > scanEnd) {
      console.warn(`[trims] budget spent after ${i}/${known.length} known borrowers`);
      break;
    }
    const accounts = known.slice(i, i + PAGE);
    try {
      const positions = await readPositions(client, d, accounts);
      planned.push(...planPage(marketSnaps, accounts, positions));
      const { debtors, complete } = withDebt(accounts, positions, d.markets.length);
      if (!complete) continue;
      const owing = new Set(debtors.map((a) => a.toLowerCase()));
      for (const a of accounts) {
        if (owing.has(a)) continue;
        delete index.accounts[a];
        indexChanged = true;
      }
    } catch (err) {
      console.error('[trims] borrowers unreadable:', shortError(err));
    }
  }

  // Then every account, a few pages a run, from where the last run stopped. A page that can't be read in full stops the
  // rotation there, to be read again next run.
  const indexed = new Set(Object.keys(index.accounts));
  const pages = totalPages(counts);
  const saved = await store.get<number>(START_KEY);
  const first = rotateStart(saved, pages);
  let stoppedAt: number | null = null;
  let pagesRead = 0;
  for (const page of pageOrder(first, pages)) {
    if (pagesRead === ROTATION_PAGES || Date.now() > scanEnd) {
      stoppedAt = page;
      break;
    }
    const at = pageAt(factories, counts, page)!;
    try {
      const accounts = await client.readContract({
        address: at.f.factory,
        abi: accountFactoryAbi,
        functionName: 'accountsPage',
        args: [BigInt(at.start), BigInt(PAGE)],
      });
      const positions = await readPositions(client, d, accounts);
      const { debtors, complete } = withDebt(accounts, positions, d.markets.length);
      if (!complete) throw new Error('some positions unreadable');
      for (const a of debtors) {
        if (a.toLowerCase() in index.accounts) continue;
        index.accounts[a.toLowerCase()] = at.f.version;
        indexChanged = true;
      }
      // Borrowers the index already had were planned above.
      planned.push(...planPage(marketSnaps, accounts, positions).filter((p) => !indexed.has(p.account.toLowerCase())));
    } catch (err) {
      console.error(`[trims] page ${page + 1}/${pages} (v${at.f.version} accounts from ${at.start}) unreadable:`, shortError(err));
      stoppedAt = page;
      break;
    }
    pagesRead++;
  }
  await saveIndex(store, index, indexChanged, blockBefore, head).catch((err) => console.error('[trims] index not saved:', shortError(err)));

  // Trims off, or the market's PreLiquidation not authorized yet (a new one waits for syncTrims): they would revert.
  let allowed: boolean[] = [];
  try {
    allowed = await readTrimsAllowed(client, d, planned);
  } catch (err) {
    console.error('[trims] authorizations unreadable:', shortError(err));
  }
  const ready = planned.filter((_, t) => allowed[t]);

  if (ready.length) {
    let balance = await client.readContract({ address: d.usdg, abi: tokenAbi, functionName: 'balanceOf', args: [keeper.address] });
    const funded: Planned[] = [];
    for (const p of ready) {
      if (balance < p.plan.repaidAssets) {
        actions.push({ account: p.account, symbol: p.snap.market.symbol, action: 'short', reason: 'keeper needs USDG' });
        continue;
      }
      balance -= p.plan.repaidAssets;
      funded.push(p);
    }
    const approvedTo = await approveTrims(client, send, d, keeper.address, funded);
    for (const { snap, account, plan } of funded) {
      const symbol = snap.market.symbol;
      if (Date.now() > end) break;
      if (!approvedTo.has(snap.trims.address.toLowerCase())) {
        actions.push({ account, symbol, action: 'failed', reason: 'approval failed' });
        continue;
      }
      try {
        const data = encodeFunctionData({ abi: preLiquidationAbi, functionName: 'preLiquidate', args: [account, 0n, plan.repaidShares, '0x'] });
        const hash = await send(snap.trims.address, data, 'trim');
        sent.push({ index: actions.length, hash });
        actions.push({ account, symbol, action: 'trimmed', repaid: (Number(plan.repaidAssets) / 1e6).toFixed(2), txHash: hash });
      } catch (err) {
        actions.push({ account, symbol, action: 'failed', reason: shortError(err) });
      }
    }
  }

  // Receipts together, for whatever the budget has left (at least MIN_RECEIPT_WAIT_MS).
  const timeout = Math.min(RECEIPT_TIMEOUT_MS, Math.max(MIN_RECEIPT_WAIT_MS, end - Date.now()));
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
      const r = await redeemAllShares(client, send, snap.market.collateral.address, keeper.address);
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

  // When every page fits in a run, the start needn't move.
  const next = stoppedAt === null && pages <= ROTATION_PAGES ? 0 : nextStart(first, stoppedAt, pages);
  if (next !== (saved ?? 0)) await store.put(START_KEY, next);
  if (actions.length) {
    console.log(
      `[trims] ${actions.map((a) => `${a.symbol} ${a.account.slice(0, 8)} ${a.action}${a.repaid ? ` ${a.repaid} USDG` : ''}${a.reason ? ` (${a.reason})` : ''}`).join(' | ')}`,
    );
  }
  return actions;
}

type Planned = { snap: TrimSnap; account: Address; plan: TrimPlan };

/** Every market's snapshot, each on its own: one that fails is logged and left out, and the others go on. */
async function readSnapshots(client: PublicClient, d: SkateDeployment): Promise<{ snaps: MarketSnapshot[]; failed: string[] }> {
  const results = await Promise.all(
    d.markets.map((m) =>
      readMarketSnapshot(client, d, m).catch((err) => {
        console.error(`[trims] ${m.symbol} snapshot failed:`, shortError(err));
        return m.symbol;
      }),
    ),
  );
  return {
    snaps: results.filter((r): r is MarketSnapshot => typeof r !== 'string'),
    failed: results.filter((r): r is string => typeof r === 'string'),
  };
}

/**
 * Sets the keeper's allowance to each trim contract the run's trims go through: what they plan to repay plus
 * APPROVAL_SLACK_BPS, and only where what's left of an earlier approval doesn't cover it. Waits for each approval, as
 * the trims' gas estimates need it in place. Returns the contracts the trims may go through.
 */
async function approveTrims(
  client: Pick<PublicClient, 'readContract' | 'waitForTransactionReceipt'>,
  send: Sender,
  d: Pick<SkateDeployment, 'usdg'>,
  keeper: Address,
  trims: readonly Planned[],
): Promise<Set<string>> {
  const need = new Map<string, { pl: Address; amount: bigint }>();
  for (const t of trims) {
    const key = t.snap.trims.address.toLowerCase();
    const n = need.get(key) ?? { pl: t.snap.trims.address, amount: 0n };
    n.amount += t.plan.repaidAssets;
    need.set(key, n);
  }
  const ok = new Set<string>();
  for (const [key, { pl, amount }] of need) {
    const want = (amount * (10_000n + APPROVAL_SLACK_BPS)) / 10_000n + 1n;
    try {
      const allowance = await client.readContract({ address: d.usdg, abi: tokenAbi, functionName: 'allowance', args: [keeper, pl] });
      if (allowance < want) {
        const hash = await send(d.usdg, encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [pl, want] }), 'approve');
        const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
        if (receipt.status !== 'success') throw new Error(`approval ${hash} reverted`);
      }
      ok.add(key);
    } catch (err) {
      console.error(`[trims] approving ${pl} failed:`, shortError(err));
    }
  }
  return ok;
}

const APPROVAL = parseAbiItem('event Approval(address indexed owner, address indexed spender, uint256 value)');
const APPROVALS_KEY = 'trims:approvals:v1';
/** The first-party RPC answers eth_getLogs over at most 10M blocks. */
const LOG_SPAN = 10_000_000n;
const MIN_LOG_SPAN = 100_000n;
/** eth_getLogs requests a run may spend catching up on the keeper's approvals. */
const MAX_APPROVAL_LOG_READS = 3;
/** Once caught up, the approvals cursor is written at most this often while no new spender turns up. */
const CURSOR_WRITE_MS = 10 * 60_000;

/** What the keeper has approved, from its USDG Approval logs: every spender seen, and the last block read. */
interface ApprovalsState {
  block: number;
  spenders: string[];
  at: number;
}

/**
 * Revokes every USDG allowance the keeper holds to a spender other than Morpho (the rate keeper repays there) and the
 * trim contracts the deployment pins. Spenders come from the keeper's own Approval logs, read from block 0 a few
 * requests a run until caught up.
 */
async function revokeUnpinned(
  client: PublicClient,
  send: Sender,
  d: SkateDeployment,
  keeper: Address,
  store: KeeperStore,
  end: number,
): Promise<void> {
  const state = (await store.get<ApprovalsState>(APPROVALS_KEY)) ?? { block: -1, spenders: [], at: 0 };
  const head = await client.getBlockNumber();
  const seen = new Set(state.spenders);
  let from = BigInt(state.block + 1);
  let span = LOG_SPAN;
  for (let reads = 0; reads < MAX_APPROVAL_LOG_READS && from <= head && Date.now() < end; reads++) {
    const to = from + span - 1n < head ? from + span - 1n : head;
    try {
      const logs = await client.getLogs({ address: d.usdg, event: APPROVAL, args: { owner: keeper }, fromBlock: from, toBlock: to });
      for (const l of logs) if (l.args.spender) seen.add(l.args.spender.toLowerCase());
      from = to + 1n;
    } catch (err) {
      if (span <= MIN_LOG_SPAN) throw err;
      span /= 4n;
    }
  }
  const spenders = [...seen].sort();
  const changed = spenders.length !== state.spenders.length;
  const block = Number(from - 1n);
  // Kept every run while catching up; once caught up, a few minutes of blocks re-read cost one request.
  const catchingUp = from <= head;
  if (changed || (block !== state.block && (catchingUp || Date.now() - state.at > CURSOR_WRITE_MS))) {
    await store.put<ApprovalsState>(APPROVALS_KEY, { block, spenders, at: Date.now() }, 30 * 86_400);
  }
  const trusted = new Set([d.morpho, ...d.markets.flatMap((m) => (m.preLiquidation ? [m.preLiquidation] : []))].map((a) => a.toLowerCase()));
  const foreign = spenders.filter((s) => !trusted.has(s)) as Address[];
  if (foreign.length === 0) return;
  const allowances = await client.multicall({
    contracts: foreign.map((spender) => ({ address: d.usdg, abi: tokenAbi, functionName: 'allowance', args: [keeper, spender] }) as const),
    allowFailure: true,
  });
  for (const [i, spender] of foreign.entries()) {
    const r = allowances[i]!;
    if (r.status !== 'success' || r.result === 0n) continue;
    try {
      const hash = await send(d.usdg, encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [spender, 0n] }), 'approve');
      console.error(`[trims] revoked the keeper's allowance to ${spender}, which no market pins: ${hash}`);
    } catch (err) {
      console.error(`[trims] revoking ${spender} failed:`, shortError(err));
    }
  }
}

/** Every market's position for every account, in one multicall (market-major order). */
function readPositions(client: PublicClient, d: SkateDeployment, accounts: readonly Address[]) {
  return client.multicall({
    contracts: d.markets.flatMap((m) => accounts.map((a) => ({ address: d.morpho, abi: morphoAbi, functionName: 'position', args: [m.id, a] }) as const)),
    allowFailure: true,
    batchSize: MULTICALL_BYTES,
  });
}

/**
 * The page's trims, market by market (`snaps` in the positions' market order, null for a market not trimmed this run).
 * A dust trim seizes nothing, which Morpho refuses, so it's left out.
 */
export function planPage(
  snaps: readonly (TrimSnap | null)[],
  accounts: readonly Address[],
  positions: readonly ({ status: 'success'; result: readonly [bigint, bigint, bigint] } | { status: 'failure' } | undefined)[],
): Planned[] {
  const planned: Planned[] = [];
  for (const [s, snap] of snaps.entries()) {
    if (!snap) continue;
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
