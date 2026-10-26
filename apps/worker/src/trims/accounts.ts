// Which skate9 accounts the trimmer looks at: every borrower it knows of each run, from an index built out of Morpho's
// Borrow logs, and every account of every factory a few pages a run, as a slow background rotation that also finds
// borrowers from before the logs it reads.
import { accountFactoryAbi, type AccountVersion, type SkateDeployment } from '@skate/sdk';
import { parseAbiItem, type Address, type PublicClient } from 'viem';
import { shortError } from '../keeper/chain';
import type { KeeperStore } from '../state';

/** Accounts per page. */
export const PAGE = 250;

/** A factory whose accounts may still hold positions, and the version of its accounts. */
export interface TrimFactory {
  factory: Address;
  version: AccountVersion;
}

/**
 * The factories trims cover: the current one, the previous one, and older ones from v5 on, which list their accounts
 * (accountCount, accountsPage) and answer isAccount. v3 and v4 do neither.
 */
export function trimFactories(d: Pick<SkateDeployment, 'accounts' | 'previousAccounts' | 'olderAccounts'>): TrimFactory[] {
  const all = [d.accounts, d.previousAccounts, ...d.olderAccounts].filter((a): a is NonNullable<typeof a> => !!a);
  return all.filter((a, i) => i < 2 || a.version >= 5).map((a) => ({ factory: a.factory, version: a.version }));
}

/** Each factory's account count, null where it couldn't be read (logged). */
export async function readFactoryCounts(client: Pick<PublicClient, 'multicall'>, factories: readonly TrimFactory[]): Promise<(number | null)[]> {
  const results = await client.multicall({
    contracts: factories.map((f) => ({ address: f.factory, abi: accountFactoryAbi, functionName: 'accountCount' }) as const),
    allowFailure: true,
  });
  return results.map((r, i) => {
    if (r.status === 'success') return Number(r.result);
    console.error(`[trims] v${factories[i]!.version} factory ${factories[i]!.factory} unreadable:`, shortError(r.error));
    return null;
  });
}

/** Rotation page `page` over every factory's pages in turn: which factory, and the first account index on it. */
export function pageAt(factories: readonly TrimFactory[], counts: readonly (number | null)[], page: number): { f: TrimFactory; start: number } | null {
  let p = page;
  for (const [i, f] of factories.entries()) {
    const pages = Math.ceil((counts[i] ?? 0) / PAGE);
    if (p < pages) return { f, start: p * PAGE };
    p -= pages;
  }
  return null;
}

export const totalPages = (counts: readonly (number | null)[]) => counts.reduce<number>((n, c) => n + Math.ceil((c ?? 0) / PAGE), 0);

/** Borrowers seen in Morpho's Borrow logs that a known factory made: account (lowercase) → its version. */
export interface BorrowerIndex {
  /** The last block the logs were read to. */
  block: number;
  accounts: Record<string, AccountVersion>;
  /** When it was last written (unix ms). */
  at: number;
}

export const INDEX_KEY = 'trims:borrowers:v1';
const BORROW = parseAbiItem('event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)');
/** Robinhood Chain's first-party RPC answers eth_getLogs over at most 10M blocks (other chains: keeper/chains.ts). */
const LOG_SPAN = 10_000_000n;
const MIN_LOG_SPAN = 100_000n;
/** eth_getLogs requests a run may spend catching up. */
const MAX_LOG_READS = 3;
/** Once caught up, the index is written at most this often while no new borrower turns up. */
const INDEX_WRITE_MS = 10 * 60_000;

export async function loadIndex(store: KeeperStore, d: Pick<SkateDeployment, 'deployedAtBlock'>): Promise<BorrowerIndex> {
  const saved = await store.get<BorrowerIndex>(INDEX_KEY);
  return saved && typeof saved.block === 'number' && saved.accounts ? saved : { block: d.deployedAtBlock - 1, accounts: {}, at: 0 };
}

/**
 * Adds the accounts Morpho's Borrow logs name on the deployment's markets since the index's block, keeping only those a
 * known factory made (the rate keeper and wallets borrow too). A few log windows a run, until caught up with `head`.
 * When an account can't be checked, the index stays where it was, to read those logs again next run. `spans`: the
 * widest window the RPC answers and the least it backs off to (default Robinhood Chain's).
 */
export async function discoverBorrowers(
  client: Pick<PublicClient, 'getLogs' | 'multicall'>,
  d: Pick<SkateDeployment, 'morpho' | 'markets'>,
  factories: readonly TrimFactory[],
  index: BorrowerIndex,
  head: bigint,
  end: number,
  spans: { span: bigint; min: bigint } = { span: LOG_SPAN, min: MIN_LOG_SPAN },
): Promise<number> {
  let from = BigInt(index.block + 1);
  let span = spans.span;
  let added = 0;
  const ids = d.markets.map((m) => m.id);
  for (let reads = 0; reads < MAX_LOG_READS && from <= head && Date.now() < end; reads++) {
    const to = from + span - 1n < head ? from + span - 1n : head;
    let logs: { args: { onBehalf?: Address } }[];
    try {
      logs = await client.getLogs({ address: d.morpho, event: BORROW, args: { id: ids }, fromBlock: from, toBlock: to });
    } catch (err) {
      if (span <= spans.min) throw err;
      span /= 4n;
      continue;
    }
    const fresh = [...new Set(logs.flatMap((l) => (l.args.onBehalf ? [l.args.onBehalf.toLowerCase()] : [])))].filter((a) => !(a in index.accounts));
    if (fresh.length) {
      const versions = await accountVersions(client, factories, fresh as Address[]);
      versions.forEach((v, i) => {
        if (v === null) return;
        index.accounts[fresh[i]!] = v;
        added++;
      });
    }
    index.block = Number(to);
    from = to + 1n;
  }
  return added;
}

/** Which factory made each address (the first that says it's its account), or null for none; throws on a failed read. */
async function accountVersions(client: Pick<PublicClient, 'multicall'>, factories: readonly TrimFactory[], who: readonly Address[]): Promise<(AccountVersion | null)[]> {
  const results = await client.multicall({
    contracts: who.flatMap((a) => factories.map((f) => ({ address: f.factory, abi: accountFactoryAbi, functionName: 'isAccount', args: [a] }) as const)),
    allowFailure: true,
  });
  return who.map((_, i) => {
    const answers = results.slice(i * factories.length, (i + 1) * factories.length);
    const k = answers.findIndex((r) => r.status === 'success' && r.result === true);
    if (k >= 0) return factories[k]!.version;
    if (answers.some((r) => r.status !== 'success')) throw new Error('isAccount unreadable');
    return null;
  });
}

/** Writes the index when it changed, every run while catching up, and otherwise at most every INDEX_WRITE_MS. */
export async function saveIndex(store: KeeperStore, index: BorrowerIndex, changed: boolean, blockBefore: number, head: bigint): Promise<void> {
  const moved = index.block !== blockBefore;
  const catchingUp = BigInt(index.block) < head;
  if (!changed && !(moved && (catchingUp || Date.now() - index.at > INDEX_WRITE_MS))) return;
  index.at = Date.now();
  await store.put(INDEX_KEY, index, 30 * 86_400);
}

/** Which of `accounts` owe anything in any market (positions in market-major order), and whether every read succeeded. */
export function withDebt(
  accounts: readonly Address[],
  positions: readonly ({ status: 'success'; result: readonly [bigint, bigint, bigint] } | { status: 'failure' } | undefined)[],
  markets: number,
): { debtors: Address[]; complete: boolean } {
  const owes = new Set<number>();
  let complete = true;
  for (let k = 0; k < markets; k++) {
    accounts.forEach((_, i) => {
      const r = positions[k * accounts.length + i];
      if (!r || r.status !== 'success') complete = false;
      else if (r.result[1] > 0n) owes.add(i);
    });
  }
  return { debtors: accounts.filter((_, i) => owes.has(i)), complete };
}
