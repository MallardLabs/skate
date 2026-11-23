import {
  accountAbi,
  accountFactoryAbi,
  collateralValue,
  deployments,
  isPriced,
  marketKey,
  morphoAbi,
  planTrim,
  preLiquidationAbi,
  readMarketSnapshot,
  toAssetsUp,
  tokenAbi,
  WAD,
  type AccountVersion,
  type AnyMarketSnapshot,
  type MarketSnapshot,
  type MarketSnapshotBase,
  type SkateDeployment,
  type SkateMarket,
  type TrimPlan,
} from '@skate/sdk';
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, parseAbi, parseAbiItem, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import type { Env } from '../env';
import { shortError } from '../keeper/chain';
import { chainAlerts, chainSigningSender, chainStore, chainTag, ROBINHOOD_TESTNET, type KeeperChain } from '../keeper/chains';
import { alertOperator, eth, KEEPER_ETH_LOW_WEI, type OpsAlert } from '../keeper/ops';
import { keeperAccount, normalizePrivateKey } from '../keeper/run';
import { receiptWait, type Sender } from '../keeper/send';
import { mirrorFor, RATE_LIMITS, rateMirrors, rateTargets, targetFor, type RateMirrors } from '../rates/config';
import { keeperStore, nextStart, pageOrder, rotateStart, type KeeperStore } from '../state';
import type { TrimsRunAction, TrimsRunSummary } from '../types';
import { redeemShares } from '../vaults/run';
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
  type TrimFactory,
} from './accounts';

/**
 * Gentle trimmer: every minute, find skate9 accounts inside a market's trim band (past where trims start, short of
 * Morpho's liquidation line) and trim each one through the market's PreLiquidation contract: repay the slice it
 * allows and take that much collateral plus its small fee. One trim per position per run, so a position that keeps
 * sliding is trimmed step by step, the one closest to liquidation first. The keeper pays in USDG, never from the part
 * the rate keeper may need to repay with (trimsReserve) nor from what an earlier trim still pending may pull
 * (pendingPulls); a trim it can't pay for is reported short. On testnet it keeps the collateral it takes, except a
 * vault market's (spUSDG), which it redeems from the vault for USDG again, as much as the vault can pay out now, as
 * there is no pool to sell it in.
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
 * accounts come in one multicall. A run stops reading after SCAN_BUDGET_MS and sending after RUN_BUDGET_MS, and the
 * next picks up the borrowers and the pages where it stopped (cursors and index in KEEPER KV when bound). Trims are
 * sent back to back and their receipts awaited together, never longer than the budget's remainder. A position is skipped when its account has trims off or hasn't authorized the market's
 * PreLiquidation, and when its trim would seize nothing (dust). An account with trims on that hasn't authorized the
 * listed contract, or still authorizes one its factory no longer lists, is asked to follow the listing (syncTrims).
 *
 * Each run's summary goes to KEEPER KV for /v1/keeper/status, and short or failed trims, unreadable markets or
 * factories and low balances to the operator (keeper/ops.ts).
 *
 * It runs on each chain it's given (keeper/chains.ts), with that chain's deployment, signing RPC, log windows and
 * KEEPER KV keys. On Base Sepolia no rate keeper needs a reserve kept, and the keeper mints the mock USDC a run's trims
 * need rather than report them short.
 */

const RECEIPT_TIMEOUT_MS = 20_000;
/** Pages of every account the background rotation reads a run, after the known borrowers. */
const ROTATION_PAGES = 4;
/** Stop reading pages this long into a run, leaving the rest of the budget for sending. */
const SCAN_BUDGET_MS = 12_000;
/** Stop sending trims this long into a run. */
const RUN_BUDGET_MS = 20_000;
/** Receipts get at least this long, even when the budget is spent, unless the chain's deadline is nearer. */
const MIN_RECEIPT_WAIT_MS = 5_000;
const START_KEY = 'trims:startPage:v1';
/** Where in the index the walk over known borrowers starts (a key's position). */
const KNOWN_START_KEY = 'trims:knownStart:v1';
export const SUMMARY_KEY = 'trims:summary:v1';
const SYNCED_KEY = 'trims:synced:v1';
/** An account asked to sync its trims isn't asked again for this long. */
const SYNC_EVERY_MS = 24 * 3_600_000;
const MAX_SYNCS = 5;
/** Actions kept in the saved summary (its counts cover them all). */
const SUMMARY_ACTIONS = 50;
/** Accounts from this version on can be asked to sync their trims (syncTrims). */
const SYNC_FROM_VERSION = 7;
/** Multicall calldata per eth_call: a few hundred reads to a subrequest. */
const MULTICALL_BYTES = 32_768;
/**
 * A trim repays a little more than planned when interest accrues between the plan and its block: the approval covers
 * the run's planned repayments plus this much (bps).
 */
const APPROVAL_SLACK_BPS = 10n;

export type TrimSnap = MarketSnapshot & { trims: NonNullable<MarketSnapshot['trims']> };

export interface TrimsOptions {
  /** The chain to trim on (default Robinhood Chain testnet). */
  chain?: KeeperChain;
  /** Overrides the SDK's deployment on that chain (tests). */
  deployment?: SkateDeployment;
  /** Unix ms the minute's whole chain must be done by: the run's budgets end no later. */
  deadline?: number;
}

/**
 * Why a market can't be trimmed this run, or null when it can. Only the trim contract the deployment pins is trusted:
 * the keeper approves and calls what it trims through. `openCheck`: the factory's open check asked again where the
 * snapshot has none (openCheckAgain), overriding the snapshot's.
 */
export function trimSkipReason(
  snap: Pick<MarketSnapshotBase, 'market' | 'trims' | 'trimsUnknown' | 'openCheck'> & { priceUnavailable?: boolean },
  openCheck: 'paused' | 'unread' | null = null,
): string | null {
  // preLiquidate prices the seized collateral with the oracle: one that can't price the market has no trim to give.
  if (snap.priceUnavailable) return 'no oracle price';
  if (snap.trimsUnknown) return 'trims unknown';
  if (!snap.trims) return 'no trims';
  const pin = snap.market.preLiquidation;
  if (!pin || snap.trims.address.toLowerCase() !== pin.toLowerCase()) return 'trim contract not pinned';
  // While the issuer pauses its price the oracle is frozen: a trim would take collateral at a stale price.
  if (snap.openCheck === 'paused' || openCheck === 'paused') return 'price paused';
  // A check that couldn't be had may be hiding that pause (2026-10-29 final review, F-11).
  if (openCheck === 'unread') return 'price unknown';
  return null;
}

/**
 * The factory's open check on `market`, asked again for a snapshot that has none or couldn't read it ('unknown': no
 * revert came back; a pool off the oracle and any other refusal are named, 'pool' and 'refused', and hold no trim):
 * 'paused' for PricePaused, null for any other revert with an error in it, and 'unread' for everything else. viem
 * takes a node's internal error (-32603) for a revert too, so one without revert data counts as unread, as does a feed
 * that reverts with nothing to say.
 */
export async function openCheckAgain(client: PublicClient, d: SkateDeployment, market: SkateMarket): Promise<'paused' | 'unread' | null> {
  if (!d.accounts) return null;
  try {
    await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: 'checkOpen', args: [market.params] });
    return null;
  } catch (err) {
    const reverted = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    if (!(reverted instanceof ContractFunctionRevertedError) || !reverted.raw || reverted.raw === '0x') return 'unread';
    return reverted.data?.errorName === 'PricePaused' ? 'paused' : null;
  }
}

/** A trim the run found: whose, how far along the band (`risk`, LTV over LLTV, WAD), and the account's version. */
type Planned = { snap: TrimSnap; account: Address; plan: TrimPlan; risk: bigint; version?: AccountVersion };

type Positions = readonly ({ status: 'success'; result: readonly [bigint, bigint, bigint] } | { status: 'failure' } | undefined)[];

const short = (a: Address) => a.slice(0, 10);
/** A loan-token amount in whole tokens, at `decimals` (the deployment's loan token: 2026-10-29 D-07). */
const whole = (raw: bigint, decimals: number) => Number(raw / 10n ** BigInt(decimals));
/** A testnet mock loan token's mint (the keeper is one of its minters on chains that let it mint). */
const MINT_ABI = parseAbi(['function mint(address to, uint256 amount)']);

export async function runTrims(env: Env, opts: TrimsOptions = {}): Promise<TrimsRunSummary> {
  const startedAt = Date.now();
  const chain = opts.chain ?? ROBINHOOD_TESTNET;
  const tag = chainTag('trims', chain);
  const d: SkateDeployment | undefined = opts.deployment ?? deployments[chain.id];
  const store = chainStore(keeperStore(env), chain);
  const summary: TrimsRunSummary = {
    startedAt,
    durationMs: 0,
    counts: { trimmed: 0, short: 0, failed: 0, synced: 0 },
    actions: [],
    keeperLoan: null,
    reserveLoan: 0,
    keeperEth: null,
    borrowers: 0,
    pages: { read: 0, total: 0 },
    factories: [],
    skipped: [],
  };
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!d?.accounts || !pk) return { ...summary, error: !pk ? 'KEEPER_PK not set or malformed' : 'no account factory' };
  const keeper = keeperAccount(pk);
  const { client, send } = chainSigningSender(env, keeper, chain);
  const end = Math.min(startedAt + RUN_BUDGET_MS, opts.deadline ?? Infinity);
  const scanEnd = Math.min(startedAt + SCAN_BUDGET_MS, end);
  const factories = trimFactories(d);
  const actions: (TrimsRunAction & { full: Address })[] = [];
  const act = (account: Address, symbol: string, action: TrimsRunAction['action'], extra: Partial<TrimsRunAction> = {}) =>
    actions.push({ account: short(account), full: account, symbol, action, ...extra }) - 1;

  let counts: (number | null)[];
  let read: Awaited<ReturnType<typeof readSnapshots>>;
  let index: Awaited<ReturnType<typeof loadIndex>>;
  let head: bigint;
  let funds: Funds;
  try {
    [counts, read, index, head, funds] = await Promise.all([
      readFactoryCounts(client, factories),
      readSnapshots(client, d, tag),
      loadIndex(store, d),
      client.getBlockNumber(),
      readFunds(client, d, keeper.address),
    ]);
  } catch (err) {
    const rpc = chain.kvPrefix ? `${chain.name} RPC` : 'testnet RPC';
    return finish(env, store, { ...summary, error: `${rpc} unavailable: ${shortError(err)}` }, [], d, chain);
  }
  summary.factories = factories.map((f, i) => ({ version: f.version, accounts: counts[i]! }));
  const loanDecimals = d.markets[0]?.loan.decimals ?? 6;
  summary.keeperLoan = funds.usdg === null ? null : whole(funds.usdg, loanDecimals);
  summary.keeperEth = funds.eth === null ? null : eth(funds.eth);
  summary.skipped = read.failed.map((symbol) => ({ symbol, reason: 'snapshot failed' }));
  // A snapshot whose open check couldn't be read ('unknown'), or that has none, asks once more: only a read that fails
  // again, or a pause, holds the trims. The chain's other answers ('pool', 'refused') never do.
  const checked = await Promise.all(
    read.snaps.map((s) => ((s.openCheck === null || s.openCheck === 'unknown') && s.trims && !s.trimsUnknown && isPriced(s) ? openCheckAgain(client, d, s.market) : null)),
  );
  const snaps = read.snaps.filter((s, i): s is TrimSnap => {
    const reason = trimSkipReason(s, checked[i]);
    if (reason && reason !== 'no trims') {
      console.warn(`${tag} ${marketKey(s.market)} left out: ${reason}`);
      summary.skipped.push({ symbol: marketKey(s.market), reason });
    }
    return reason === null;
  });
  // Each market's trimmable snapshot, in the deployment's order (null where it can't be trimmed this run).
  const bySnap = new Map(snaps.map((s) => [s.market.id.toLowerCase(), s]));
  const marketSnaps = d.markets.map((m) => bySnap.get(m.id.toLowerCase()) ?? null);
  const loan = d.loanSymbol ?? 'USDG';
  // Only a chain with a rate keeper needs USDG kept back for its repays. Null: the keeper's debt on a market the rate
  // keeper targets couldn't be read, so how much is unknown, and all of it is kept back this run.
  const reserve = chain.rateKeeper ? trimsReserve(env, funds, loanDecimals) : 0n;
  if (reserve === null) console.error(`${tag} the keeper's debt where the rate keeper works is unreadable: keeping all its ${loan} back this run`);
  summary.reserveLoan = reserve === null ? (summary.keeperLoan ?? 0) : whole(reserve, loanDecimals);

  // Allowances the keeper gave contracts no market pins (an older trim contract, or one a lying RPC named once).
  await revokeUnpinned(client, send, d, keeper.address, store, end, chain).catch((err) => console.error(`${tag} approvals unreadable:`, shortError(err)));

  // New borrowers since the last run, from Morpho's Borrow logs.
  const blockBefore = index.block;
  let indexChanged = false;
  try {
    indexChanged = (await discoverBorrowers(client, d, factories, index, head, scanEnd, { span: chain.logSpan, min: chain.minLogSpan })) > 0;
  } catch (err) {
    console.error(`${tag} borrow logs unreadable:`, shortError(err));
  }

  // Every known borrower, every run the budget allows, from where the last run's ran out and wrapping around, so the
  // ones read first can't keep those after them from being read. One whose debt is gone everywhere leaves the index.
  const planned: Planned[] = [];
  /** Per market (deployment order), the borrowers read this run and their account versions. */
  const debtorsOn: { account: Address; version: AccountVersion }[][] = d.markets.map(() => []);
  const known = Object.keys(index.accounts) as Address[];
  const savedFrom = await store.get<number>(KNOWN_START_KEY).catch(() => null);
  const from = rotateStart(savedFrom, known.length);
  const walk = [...known.slice(from), ...known.slice(0, from)];
  /** The first borrower the budget left unread: next run starts at it (by address, as paid-off ones leave the index). */
  let resume: Address | undefined;
  for (let i = 0; i < walk.length; i += PAGE) {
    if (Date.now() > scanEnd) {
      console.warn(`${tag} budget spent after ${i}/${known.length} known borrowers`);
      resume = walk[i];
      break;
    }
    const accounts = walk.slice(i, i + PAGE);
    try {
      const positions = await readPositions(client, d, accounts);
      const versionOf = (a: Address) => index.accounts[a.toLowerCase()];
      planned.push(...planPage(marketSnaps, accounts, positions).map((p) => ({ ...p, version: versionOf(p.account) })));
      noteDebtors(debtorsOn, accounts, positions, versionOf);
      const { debtors, complete } = withDebt(accounts, positions, d.markets.length);
      if (!complete) continue;
      const owing = new Set(debtors.map((a) => a.toLowerCase()));
      for (const a of accounts) {
        if (owing.has(a)) continue;
        delete index.accounts[a];
        indexChanged = true;
      }
    } catch (err) {
      console.error(`${tag} borrowers unreadable:`, shortError(err));
    }
  }
  const nextFrom = resume === undefined ? from : Math.max(0, Object.keys(index.accounts).indexOf(resume));

  // Then every account, a few pages a run, from where the last run stopped. A page that can't be read in full stops the
  // rotation there, to be read again next run.
  const indexed = new Set(Object.keys(index.accounts));
  const pages = totalPages(counts);
  const saved = await store.get<number>(START_KEY);
  const first = rotateStart(saved, pages);
  let stoppedAt: number | null = null;
  let unreached = false;
  for (const page of pageOrder(first, pages)) {
    if (summary.pages.read === ROTATION_PAGES || Date.now() > scanEnd) {
      stoppedAt = page;
      unreached = true;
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
      const fresh = (a: Address) => !indexed.has(a.toLowerCase());
      planned.push(...planPage(marketSnaps, accounts, positions).filter((p) => fresh(p.account)).map((p) => ({ ...p, version: at.f.version })));
      noteDebtors(debtorsOn, accounts, positions, (a) => (fresh(a) ? at.f.version : undefined));
    } catch (err) {
      console.error(`${tag} page ${page + 1}/${pages} (v${at.f.version} accounts from ${at.start}) unreadable:`, shortError(err));
      stoppedAt = page;
      break;
    }
    summary.pages.read++;
  }
  summary.pages.total = pages;
  summary.borrowers = Object.keys(index.accounts).length;
  await saveIndex(store, index, indexChanged, blockBefore, head).catch((err) => console.error(`${tag} index not saved:`, shortError(err)));

  // Which trims can go through (trims on, the pinned contract authorized), and which accounts should follow the
  // listing first: trims on, but the listed contract not authorized (a new one, before anyone's syncTrims).
  let state: TrimState[] = planned.map(() => ({ allowed: false, sync: false }));
  try {
    state = await readTrimState(client, d, planned);
  } catch (err) {
    console.error(`${tag} authorizations unreadable:`, shortError(err));
  }
  const syncable = planned.filter((p, t) => state[t]!.sync && (p.version ?? 0) >= SYNC_FROM_VERSION);
  // The closest to liquidation first, while the USDG past the rate keeper's reserve lasts.
  const ready = planned.filter((_, t) => state[t]!.allowed).sort((a, b) => (b.risk > a.risk ? 1 : b.risk < a.risk ? -1 : 0));
  // What an earlier run's trim whose receipt never came may still pull is spent already, as far as this run goes.
  if (funds.committed) console.warn(`${tag} keeper transactions still pending: ${whole(funds.committed, loanDecimals)} ${loan} the trim contracts may still take is held back`);
  let usdg = funds.usdg === null || funds.committed === null ? null : funds.usdg > funds.committed ? funds.usdg - funds.committed : 0n;
  // A chain whose mock loan token the keeper mints: it mints what the run's trims need instead of reporting them short.
  if (chain.mintsLoan && usdg !== null && ready.length) {
    const minted = await mintShortfall(client, send, d, keeper.address, ready, usdg, end, tag);
    usdg += minted;
  }
  let available = usdg === null || reserve === null ? 0n : usdg > reserve ? usdg - reserve : 0n;
  const unfunded =
    funds.usdg === null ? 'keeper USDG unreadable' : usdg === null ? 'pending trims unreadable' : reserve === null ? 'rate reserve unreadable' : null;
  const funded: Planned[] = [];
  for (const p of ready) {
    if (unfunded || available < p.plan.repaidAssets) {
      act(p.account, marketKey(p.snap.market), 'short', { reason: unfunded ?? 'keeper needs USDG' });
      continue;
    }
    available -= p.plan.repaidAssets;
    funded.push(p);
  }

  const sent: { index: number; hash: Hex }[] = [];
  const approvedTo = funded.length ? await approveTrims(client, send, d, keeper.address, funded, end) : new Set<string>();
  for (const { snap, account, plan } of funded) {
    const symbol = marketKey(snap.market);
    if (Date.now() > end) {
      act(account, symbol, 'failed', { reason: 'out of time' });
      continue;
    }
    if (!approvedTo.has(snap.trims.address.toLowerCase())) {
      act(account, symbol, 'failed', { reason: 'approval failed' });
      continue;
    }
    try {
      const data = encodeFunctionData({ abi: preLiquidationAbi, functionName: 'preLiquidate', args: [account, 0n, plan.repaidShares, '0x'] });
      const hash = await send(snap.trims.address, data, 'trim');
      sent.push({ index: act(account, symbol, 'trimmed', { repaid: Number(plan.repaidAssets) / 10 ** snap.market.loan.decimals }), hash });
    } catch (err) {
      act(account, symbol, 'failed', { reason: shortError(err) });
    }
  }

  // Receipts together, for whatever the budget has left (at least MIN_RECEIPT_WAIT_MS), never past the chain's deadline.
  const timeout = Math.min(Math.max(MIN_RECEIPT_WAIT_MS, end - Date.now()), receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline));
  await Promise.all(
    sent.map(async ({ index: i, hash }) => {
      const a = actions[i]!;
      try {
        const receipt = await client.waitForTransactionReceipt({ hash, timeout });
        if (receipt.status !== 'success') actions[i] = { ...a, action: 'failed', reason: `tx ${hash} reverted` };
      } catch (err) {
        actions[i] = { ...a, action: 'failed', reason: `no receipt yet: ${shortError(err)}` };
      }
    }),
  );

  // Accounts that should follow the listing: in the band without the listed contract (when their own factory lists it,
  // else a sync changes nothing), or still authorizing one their factory stopped listing (a delist, or a retune to
  // another or to none), which anyone could trim them through on its old terms.
  try {
    const wanted = syncable.length || debtorsOn.some((l) => l.length) ? await trimListings(client, d, factories) : null;
    if (wanted) {
      const inBand = syncable.filter((p) => wanted.lists(p.version!, p.snap.market) === p.snap.trims.address.toLowerCase());
      const stale = await staleTrimmers(client, d, wanted, debtorsOn, end);
      await syncTrims(send, store, [...inBand.map((p) => ({ account: p.account, market: p.snap.market })), ...stale], end, (account, symbol) =>
        act(account, symbol, 'synced'),
      );
    }
  } catch (err) {
    console.error(`${tag} trim permissions unreadable:`, shortError(err));
  }

  // A vault market's trimmed collateral goes back into USDG through its vault, as much as the vault can pay out now
  // (Spark's may hold little idle USDG); the rest waits for later runs.
  for (const m of d.markets.filter((x) => x.vault)) {
    try {
      const r = await redeemShares(client, send, m.collateral.address, keeper.address);
      if (r.action === 'short') {
        console.error(`${tag} ${marketKey(m)}: the vault can't pay out any of the keeper's ${r.shares} shares now; retrying next run`);
      } else if (r.action === 'sent') {
        if (r.left > 0n) console.warn(`${tag} ${marketKey(m)}: redeemed ${r.redeemed} shares, ${r.left} left for later runs`);
        const receipt = await client.waitForTransactionReceipt({ hash: r.hash, timeout: receiptWait(MIN_RECEIPT_WAIT_MS, opts.deadline) });
        if (receipt.status !== 'success') console.error(`${tag} ${marketKey(m)}: redeem ${r.hash} reverted; retrying next run`);
      }
    } catch (err) {
      console.error(`${tag} ${marketKey(m)}: redeem failed (${shortError(err)}); retrying next run`);
    }
  }

  // When every page fits in a run, the start needn't move.
  const next = stoppedAt === null && pages <= ROTATION_PAGES ? 0 : nextStart(first, stoppedAt, pages, unreached);
  if (next !== (saved ?? 0)) await store.put(START_KEY, next).catch((err) => console.error(`${tag} cursor not saved:`, shortError(err)));
  if (nextFrom !== (savedFrom ?? 0)) await store.put(KNOWN_START_KEY, nextFrom).catch((err) => console.error(`${tag} borrowers cursor not saved:`, shortError(err)));
  summary.actions = actions.slice(0, SUMMARY_ACTIONS).map(({ full: _full, ...a }) => a);
  for (const a of actions) summary.counts[a.action]++;
  if (actions.length) {
    console.log(
      `${tag} ${actions.map((a) => `${a.symbol} ${a.account} ${a.action}${a.repaid ? ` ${a.repaid.toFixed(2)} ${loan}` : ''}${a.reason ? ` (${a.reason})` : ''}`).join(' | ')}`,
    );
  }
  return finish(env, store, summary, read.failed, d, chain);
}

/** Saves the summary and tells the operator what needs a look. */
async function finish(
  env: Env,
  store: KeeperStore,
  summary: TrimsRunSummary,
  failedSnaps: readonly string[],
  d: SkateDeployment,
  chain: KeeperChain,
): Promise<TrimsRunSummary> {
  summary.durationMs = Date.now() - summary.startedAt;
  await store.put(SUMMARY_KEY, summary, 86_400).catch((err) => console.error(`${chainTag('trims', chain)} summary not saved:`, shortError(err)));
  await alertOperator(env, store, chainAlerts(chain, trimAlerts(summary, failedSnaps, d)));
  return summary;
}

/**
 * Mints the keeper the loan token the run's trims need past what it holds, plus a little for interest, and waits for
 * it, until `end` at most. Returns what it minted (none when the mint fails: the trims it can't pay for are short).
 */
async function mintShortfall(
  client: Pick<PublicClient, 'waitForTransactionReceipt'>,
  send: Sender,
  d: Pick<SkateDeployment, 'usdg'>,
  keeper: Address,
  trims: readonly Planned[],
  balance: bigint,
  end: number,
  tag: string,
): Promise<bigint> {
  const need = trims.reduce((sum, t) => sum + t.plan.repaidAssets, 0n);
  const want = (need * (10_000n + APPROVAL_SLACK_BPS)) / 10_000n + 1n;
  if (balance >= want) return 0n;
  const amount = want - balance;
  try {
    const hash = await send(d.usdg, encodeFunctionData({ abi: MINT_ABI, functionName: 'mint', args: [keeper, amount] }), 'mint');
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, end) });
    if (receipt.status !== 'success') throw new Error(`mint ${hash} reverted`);
    return amount;
  } catch (err) {
    console.error(`${tag} minting the loan token failed:`, shortError(err));
    return 0n;
  }
}

/** What in a run's summary the operator should hear about. */
export function trimAlerts(s: TrimsRunSummary, failedSnaps: readonly string[], d: Pick<SkateDeployment, 'previousAccounts' | 'loanSymbol'>): OpsAlert[] {
  const out: OpsAlert[] = [];
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const loan = d.loanSymbol ?? 'USDG';
  if (s.error) out.push({ key: 'trims:error', text: `Trims didn't run: ${s.error}.` });
  if (s.counts.short) {
    out.push({
      key: 'trims:short',
      text: `${plural(s.counts.short, 'trim')} short of ${loan}. The keeper holds ${s.keeperLoan ?? '?'} ${loan}, ${s.reserveLoan} kept for rates.`,
    });
  }
  if (s.counts.failed) {
    const why = s.actions.find((a) => a.action === 'failed')?.reason ?? 'unknown';
    out.push({ key: 'trims:failed', text: `${plural(s.counts.failed, 'trim')} failed: ${why}.` });
  }
  for (const [i, f] of s.factories.entries()) {
    if (f.accounts === null) out.push({ key: `trims:factory:${f.version}`, text: `The v${f.version} account factory can't be read.` });
    else if (i === 1 && d.previousAccounts && f.accounts === 0) {
      out.push({ key: 'trims:previous', text: `The previous factory (v${f.version}) lists no accounts.` });
    }
  }
  if (failedSnaps.length) out.push({ key: 'trims:snapshots', text: `Trims couldn't read ${failedSnaps.join(', ')}.` });
  const unpriced = s.skipped.filter((x) => x.reason === 'no oracle price').map((x) => x.symbol);
  if (unpriced.length) out.push({ key: 'trims:unpriced', text: `No oracle price on ${unpriced.join(', ')}: no trims there.` });
  if (s.keeperLoan !== null && s.keeperLoan < s.reserveLoan) {
    out.push({ key: 'keeper:usdg', text: `Keeper ${loan} is under what the rate keeper needs: ${s.keeperLoan} of ${s.reserveLoan}.` });
  }
  if (s.keeperEth !== null && s.keeperEth < eth(KEEPER_ETH_LOW_WEI)) {
    out.push({ key: 'keeper:eth', text: `Keeper ETH is low: ${s.keeperEth} ETH.` });
  }
  return out;
}

interface Funds {
  usdg: bigint | null;
  eth: bigint | null;
  /**
   * Per market (deployment order): the keeper's own debt there and the market's supply, for the rate keeper's reserve;
   * the debt null where either read failed.
   */
  markets: { /** The market's key (marketKey). */ key: string; keeperDebt: bigint | null; supply: bigint }[];
  /** USDG the keeper's transactions still pending may yet pull (pendingPulls). */
  committed: bigint | null;
}

/** The keeper's USDG and ETH, its own positions with their markets' totals, and its pending pulls; null where a read failed. */
async function readFunds(client: PublicClient, d: SkateDeployment, keeper: Address): Promise<Funds> {
  const [usdg, ethBalance, markets, positions, committed] = await Promise.all([
    client.readContract({ address: d.usdg, abi: tokenAbi, functionName: 'balanceOf', args: [keeper] }).catch(() => null),
    client.getBalance({ address: keeper }).catch(() => null),
    client.multicall({
      contracts: d.markets.map((m) => ({ address: d.morpho, abi: morphoAbi, functionName: 'market', args: [m.id] }) as const),
      allowFailure: true,
    }),
    client.multicall({
      contracts: d.markets.map((m) => ({ address: d.morpho, abi: morphoAbi, functionName: 'position', args: [m.id, keeper] }) as const),
      allowFailure: true,
    }),
    pendingPulls(client, d, keeper).catch(() => null),
  ]);
  return {
    usdg,
    eth: ethBalance,
    markets: d.markets.map((m, i) => {
      const market = markets[i]!;
      const position = positions[i]!;
      // A failed item (or a failed aggregate3, which viem reports as every item failed) says nothing about the debt.
      if (market.status !== 'success' || position.status !== 'success') return { key: marketKey(m), keeperDebt: null, supply: 0n };
      const [supply, , borrowAssets, borrowShares] = market.result;
      return { key: marketKey(m), keeperDebt: toAssetsUp(position.result[1], borrowAssets, borrowShares), supply };
    }),
    committed,
  };
}

/**
 * The USDG the keeper's transactions still pending may yet pull, from the signing RPC. While its pending nonce is ahead
 * of the mined one (a trim from an earlier run whose receipt never came, say), the balance read at latest still holds
 * what such a trim will take, which is at most what the pinned trim contracts are still allowed: their allowances, read
 * at latest too. None while nothing is pending.
 */
async function pendingPulls(client: PublicClient, d: SkateDeployment, keeper: Address): Promise<bigint> {
  const [mined, pending] = await Promise.all([
    client.getTransactionCount({ address: keeper, blockTag: 'latest' }),
    client.getTransactionCount({ address: keeper, blockTag: 'pending' }),
  ]);
  if (pending <= mined) return 0n;
  const pins = [...new Set(d.markets.flatMap((m) => (m.preLiquidation ? [m.preLiquidation.toLowerCase() as Address] : [])))];
  const allowances = await client.multicall({
    contracts: pins.map((pl) => ({ address: d.usdg, abi: tokenAbi, functionName: 'allowance', args: [keeper, pl] }) as const),
    allowFailure: false,
  });
  return allowances.reduce((sum, a) => sum + a, 0n);
}

/**
 * The keeper's USDG the trims leave alone: TRIMS_USDG_RESERVE (whole tokens, at `loanDecimals`) when set; otherwise what one run of the
 * rate keeper could repay: per market it targets or mirrors (by key: NVDA's target isn't NVDA-galaxy's), the keeper's
 * debt there or the most one run moves (a tenth of the market's supply), whichever is less. Null when the debt on such
 * a market couldn't be read: a failed read mustn't shrink the reserve, so the run keeps all the USDG back.
 */
export function trimsReserve(
  env: Pick<Env, 'TRIMS_USDG_RESERVE' | 'RATE_TARGETS' | 'RATE_MIRRORS'>,
  funds: Pick<Funds, 'markets'>,
  loanDecimals = 6,
): bigint | null {
  const fixed = Number(env.TRIMS_USDG_RESERVE?.trim() || NaN);
  if (Number.isFinite(fixed) && fixed >= 0) return BigInt(Math.floor(fixed)) * 10n ** BigInt(loanDecimals);
  let targets: ReturnType<typeof rateTargets> = null;
  let mirrors: RateMirrors = {};
  try {
    targets = rateTargets(env as Env);
    mirrors = rateMirrors(env);
  } catch {
    // A malformed RATE_TARGETS or RATE_MIRRORS stops the rate keeper too: nothing to keep back for it.
    return 0n;
  }
  if (!targets) return 0n;
  const step = BigInt(Math.round(RATE_LIMITS.maxStep * 1e6));
  let sum = 0n;
  for (const m of funds.markets) {
    if (targetFor(targets, m.key) === null && mirrorFor(mirrors, m.key) === null) continue;
    if (m.keeperDebt === null) return null;
    const most = (m.supply * step) / 1_000_000n;
    sum += m.keeperDebt < most ? m.keeperDebt : most;
  }
  return sum;
}

/** Every market's snapshot, each on its own: one that fails is logged and left out, and the others go on. */
async function readSnapshots(client: PublicClient, d: SkateDeployment, tag = '[trims]'): Promise<{ snaps: AnyMarketSnapshot[]; failed: string[] }> {
  const results = await Promise.all(
    d.markets.map((m) =>
      readMarketSnapshot(client, d, m).catch((err) => {
        console.error(`${tag} ${marketKey(m)} snapshot failed:`, shortError(err));
        return marketKey(m);
      }),
    ),
  );
  return {
    snaps: results.filter((r): r is AnyMarketSnapshot => typeof r !== 'string'),
    failed: results.filter((r): r is string => typeof r === 'string'),
  };
}

/** Records, per market, which of `accounts` owe there (positions in market-major order); `versionOf` undefined skips one. */
function noteDebtors(
  into: { account: Address; version: AccountVersion }[][],
  accounts: readonly Address[],
  positions: Positions,
  versionOf: (a: Address) => AccountVersion | undefined,
): void {
  into.forEach((list, k) => {
    accounts.forEach((account, i) => {
      const r = positions[k * accounts.length + i];
      const version = versionOf(account);
      if (version === undefined || !r || r.status !== 'success' || r.result[1] === 0n) return;
      list.push({ account, version });
    });
  });
}

/**
 * Sets the keeper's allowance to each trim contract the run's trims go through: what they plan to repay plus
 * APPROVAL_SLACK_BPS, and only where what's left of an earlier approval doesn't cover it. Waits for each approval, as
 * the trims' gas estimates need it in place, until `end` at most. Returns the contracts the trims may go through.
 */
async function approveTrims(
  client: Pick<PublicClient, 'readContract' | 'waitForTransactionReceipt'>,
  send: Sender,
  d: Pick<SkateDeployment, 'usdg'>,
  keeper: Address,
  trims: readonly Planned[],
  end: number,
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
        const receipt = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, end) });
        if (receipt.status !== 'success') throw new Error(`approval ${hash} reverted`);
      }
      ok.add(key);
    } catch (err) {
      console.error(`[trims] approving ${pl} failed:`, shortError(err));
    }
  }
  return ok;
}

/** What each factory (from SYNC_FROM_VERSION on) lists for each market: `lists` answers lowercase, or null when unread. */
async function trimListings(client: Pick<PublicClient, 'multicall'>, d: SkateDeployment, factories: readonly TrimFactory[]) {
  const syncable = factories.filter((f) => f.version >= SYNC_FROM_VERSION);
  const listed = await client.multicall({
    contracts: syncable.flatMap((f) => d.markets.map((m) => ({ address: f.factory, abi: accountFactoryAbi, functionName: 'trimmerFor', args: [m.params] }) as const)),
    allowFailure: true,
  });
  return {
    lists(version: AccountVersion, market: SkateMarket): string | null {
      const f = syncable.findIndex((x) => x.version === version);
      const k = d.markets.findIndex((m) => m.id === market.id);
      const r = f < 0 || k < 0 ? undefined : listed[f * d.markets.length + k];
      return r?.status === 'success' ? r.result.toLowerCase() : null;
    },
  };
}

/**
 * Borrowers (from SYNC_FROM_VERSION on) that still authorize a trim contract their factory no longer lists for the
 * market: none (a delist) or another (a retune). Read wherever the factory's listing was read; not once `end` is past.
 */
async function staleTrimmers(
  client: Pick<PublicClient, 'multicall'>,
  d: SkateDeployment,
  listings: Awaited<ReturnType<typeof trimListings>>,
  debtorsOn: readonly { account: Address; version: AccountVersion }[][],
  end: number,
): Promise<{ account: Address; market: SkateMarket }[]> {
  const listed = (version: AccountVersion, k: number) => listings.lists(version, d.markets[k]!);
  const check = debtorsOn.flatMap((list, k) => list.filter((x) => x.version >= SYNC_FROM_VERSION && listed(x.version, k) !== null).map((x) => ({ ...x, k })));
  if (check.length === 0 || Date.now() > end) return [];
  const trimmers = await client.multicall({
    contracts: check.map((x) => ({ address: x.account, abi: accountAbi, functionName: 'trimmer', args: [d.markets[x.k]!.id] }) as const),
    allowFailure: true,
    batchSize: MULTICALL_BYTES,
  });
  return check.flatMap((x, i) => {
    const r = trimmers[i]!;
    if (r.status !== 'success' || r.result === zeroAddress || r.result.toLowerCase() === listed(x.version, x.k)) return [];
    return [{ account: x.account, market: d.markets[x.k]! }];
  });
}

/** Asks each account to follow the listing (syncTrims, which anyone may call): once a day each, MAX_SYNCS a run. */
async function syncTrims(
  send: Sender,
  store: KeeperStore,
  wanted: readonly { account: Address; market: SkateMarket }[],
  end: number,
  onSent: (account: Address, symbol: string) => void,
): Promise<void> {
  if (wanted.length === 0) return;
  const now = Date.now();
  const synced = (await store.get<Record<string, number>>(SYNCED_KEY)) ?? {};
  const before = JSON.stringify(synced);
  for (const [k, at] of Object.entries(synced)) if (now - at > SYNC_EVERY_MS) delete synced[k];
  let count = 0;
  const tried = new Set<string>();
  for (const { account, market } of wanted) {
    const key = `${account.toLowerCase()}:${market.id.toLowerCase()}`;
    if (key in synced || tried.has(key) || count === MAX_SYNCS || Date.now() > end) continue;
    tried.add(key);
    try {
      const hash = await send(account, encodeFunctionData({ abi: accountAbi, functionName: 'syncTrims', args: [market.params] }), 'sync');
      synced[key] = now;
      count++;
      console.log(`[trims] ${marketKey(market)} ${short(account)} asked to follow the trim listing: ${hash}`);
      onSent(account, marketKey(market));
    } catch (err) {
      console.error(`[trims] ${marketKey(market)} ${short(account)} sync failed:`, shortError(err));
    }
  }
  if (JSON.stringify(synced) !== before) await store.put(SYNCED_KEY, synced, 2 * 86_400);
}

const APPROVAL = parseAbiItem('event Approval(address indexed owner, address indexed spender, uint256 value)');
const APPROVALS_KEY = 'trims:approvals:v1';
/** eth_getLogs requests a run may spend catching up on the keeper's approvals (each the chain's logSpan at most). */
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
 * trim contracts the deployment pins. Spenders come from the keeper's own Approval logs, read from block 0 (on a chain
 * whose logs start at the deployment, its block) a few requests a run until caught up.
 */
async function revokeUnpinned(
  client: PublicClient,
  send: Sender,
  d: SkateDeployment,
  keeper: Address,
  store: KeeperStore,
  end: number,
  chain: KeeperChain = ROBINHOOD_TESTNET,
): Promise<void> {
  const start = chain.logsFromDeployment ? d.deployedAtBlock - 1 : -1;
  const state = (await store.get<ApprovalsState>(APPROVALS_KEY)) ?? { block: start, spenders: [], at: 0 };
  const head = await client.getBlockNumber();
  const seen = new Set(state.spenders);
  let from = BigInt(state.block + 1);
  let span = chain.logSpan;
  for (let reads = 0; reads < MAX_APPROVAL_LOG_READS && from <= head && Date.now() < end; reads++) {
    const to = from + span - 1n < head ? from + span - 1n : head;
    try {
      const logs = await client.getLogs({ address: d.usdg, event: APPROVAL, args: { owner: keeper }, fromBlock: from, toBlock: to });
      for (const l of logs) if (l.args.spender) seen.add(l.args.spender.toLowerCase());
      from = to + 1n;
    } catch (err) {
      if (span <= chain.minLogSpan) throw err;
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
 * The page's trims, market by market (`snaps` in the positions' market order, null for a market not trimmed this run),
 * each with how far along the band it is (LTV over LLTV, WAD). A dust trim seizes nothing, which Morpho refuses, so
 * it's left out.
 */
export function planPage(snaps: readonly (TrimSnap | null)[], accounts: readonly Address[], positions: Positions): Planned[] {
  const planned: Planned[] = [];
  for (const [s, snap] of snaps.entries()) {
    if (!snap) continue;
    for (const [i, account] of accounts.entries()) {
      const r = positions[s * accounts.length + i];
      if (!r || r.status !== 'success') continue;
      const [, borrowShares, collateral] = r.result;
      if (borrowShares === 0n) continue;
      const debt = toAssetsUp(borrowShares, snap.state.totalBorrowAssets, snap.state.totalBorrowShares);
      const plan = planTrim(snap, { collateral, borrowShares, debt });
      if (!plan || plan.seized === 0n) continue;
      const value = collateralValue(collateral, snap.oraclePrice);
      const risk = value === 0n ? WAD : (debt * WAD * WAD) / (value * snap.market.params.lltv);
      planned.push({ snap, account, plan, risk });
    }
  }
  return planned;
}

interface TrimState {
  /** The pinned contract is authorized and trims are on: the trim can go through. */
  allowed: boolean;
  /** Trims are on but the pinned contract isn't authorized: the account should follow the listing (syncTrims). */
  sync: boolean;
}

/**
 * Whether each planned trim can go through: the account has its market's PreLiquidation authorized on Morpho and
 * trims on (`trimsOff`, which accounts without it defer to the authorization on), in one multicall. A failed
 * authorization read skips the trim this run. `sync`: trims on, the contract not authorized.
 */
export async function readTrimState(
  client: Pick<PublicClient, 'multicall'>,
  d: Pick<SkateDeployment, 'morpho'>,
  planned: readonly { snap: Pick<TrimSnap, 'market' | 'trims'>; account: Address }[],
): Promise<TrimState[]> {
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
    return {
      allowed: authorized?.status === 'success' && authorized.result === true && !(off?.status === 'success' && off.result === true),
      sync: authorized?.status === 'success' && authorized.result === false && off?.status === 'success' && off.result === false,
    };
  });
}

/** Whether each planned trim can go through (readTrimState's `allowed`). */
export async function readTrimsAllowed(
  client: Pick<PublicClient, 'multicall'>,
  d: Pick<SkateDeployment, 'morpho'>,
  planned: readonly { snap: Pick<TrimSnap, 'market' | 'trims'>; account: Address }[],
): Promise<boolean[]> {
  return (await readTrimState(client, d, planned)).map((s) => s.allowed);
}
