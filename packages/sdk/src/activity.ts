import { parseAbi, type AbiEvent, type Address, type Hex, type PublicClient } from "viem";
import { accountAbi, accountFactoryAbi, morphoAbi } from "./abis";
import { predictAccount } from "./account";
import type { AccountsDeployment, SkateDeployment, SkateMarket } from "./deployments";
import { chainProfile, robinhoodTestnet } from "./chains";

/**
 * A user's history, rebuilt from Morpho Blue events. One Skate bundle emits several Morpho events (supply collateral,
 * borrow, re-supply surplus, …); they are grouped per transaction and market into one entry, and the position is
 * replayed from the first event so each entry knows what it changed from and to.
 */
export type ActivityKind =
  | "open" // collateral + borrow into an empty position
  | "increase" // collateral + borrow into an existing position
  | "decrease" // repay + withdraw, position still open
  | "close" // repay + withdraw down to nothing
  | "deposit" // collateral only
  | "withdraw" // collateral only
  | "borrow"
  | "repay"
  | "liquidation"
  | "fee" // skate9's share of interest (accounts before v7), borrowed by the account and sent to skate9
  | "trim" // a gentle trim: skate9's keeper repaid a slice of the debt for a slice of collateral
  | "move" // a position moved into a skate9 account: from the wallet, an older account, or (v12) another market
  | "authorize"; // Morpho authorization of Skate's adapter granted or revoked

/** One filled chunk: the USDG it swapped and the collateral it bought. */
export interface ChunkPart {
  chunk: number;
  txHash: Hex;
  amountIn: bigint;
  collateral: bigint;
}

/**
 * A later chunk folded into its order's entry, at its own block (the entry sits at the block that placed the order).
 * Its deltas and fees are already in the entry's totals; what's left of those is the placing transaction's own.
 */
export interface ChunkFill {
  blockNumber: bigint;
  collateralDelta: bigint;
  debtDelta: bigint;
  fee: bigint;
  feeCollateral: bigint;
}

export interface PositionState {
  collateral: bigint;
  borrowShares: bigint;
}

export interface ActivityItem {
  kind: ActivityKind;
  txHash: Hex;
  blockNumber: bigint;
  /** Unix seconds; filled in by readActivity. */
  timestamp?: number;
  /** Absent for authorization entries. */
  market?: SkateMarket;
  /** Signed change in collateral (raw collateral units). */
  collateralDelta: bigint;
  /** Signed change in debt (raw USDG units): borrowed minus repaid, including what a liquidator repaid. */
  debtDelta: bigint;
  /** skate9's fee in this transaction, in raw USDG units (the part a sale or a buy paid in USDG, or borrowed). */
  fee?: bigint;
  /** skate9's fee paid in the asset in this transaction (collateral withdrawn), in raw collateral units. */
  feeCollateral?: bigint;
  /** Whose position changed: the wallet, or one of its skate9 accounts. */
  holder?: Address;
  /** A move: whose position it came from (the wallet, its account on an older skate9 version, or the account itself). */
  from?: Address;
  /**
   * A move between markets (v12 migrateMarket): the market the position left, when the deployment knows it. `market`
   * is the one it moved to.
   */
  fromMarket?: SkateMarket;
  /** A move between markets: what the account reported (MarketMigrated). */
  marketMove?: MarketMove;
  /** A chunk order: every chunk's transaction folded into this one entry. */
  chunks?: {
    total: number;
    parts: ChunkPart[];
    /** False while the order is still filling. */
    ended: boolean;
    /**
     * The unused deposit the account sent back when the order ended early (cancelled, expired, closed, delisted, or
     * its market's pool replaced): OrderEnded's `refunded`.
     */
    refunded?: bigint;
    /** The later fills folded in, each at its own block, so a cost basis can price each at its own price. */
    fills: ChunkFill[];
  };
  before?: PositionState;
  after?: PositionState;
  liquidation?: { liquidator: Address; repaid: bigint; seized: bigint; badDebt: bigint };
  authorized?: boolean;
}

/** A move between markets, as the account reports it (SkateAccount v12's MarketMigrated). */
export interface MarketMove {
  /** Morpho ids of the market left and the market entered, and their keys when the deployment knows them. */
  fromId: Hex;
  toId: Hex;
  fromKey?: string;
  toKey?: string;
  /** Who held the position: the owner's wallet, an older account of theirs, or the account itself. */
  source: Address;
  /** Collateral and debt taken off `from`. */
  collateral: bigint;
  debt: bigint;
  /** Collateral sold on the way, and the loan token it brought. */
  sold: bigint;
  received: bigint;
  /** What the owner put in: loan token to pay the debt down, collateral to add. */
  pulledLoan: bigint;
  pulledCollateral: bigint;
  /** Loan token borrowed on `to`. */
  borrowed: bigint;
}

/** The decoded fields of a Morpho event that buildActivity needs. */
export type MorphoEvent =
  | { event: "SupplyCollateral"; id: Hex; assets: bigint }
  /** `trim`: by a PreLiquidation contract (a gentle trim). */
  | { event: "WithdrawCollateral"; id: Hex; assets: bigint; trim?: boolean }
  /** `fee`: borrowed to skate9's fee recipient by a skate9 account, not to the user. */
  | { event: "Borrow"; id: Hex; assets: bigint; shares: bigint; fee?: boolean }
  | { event: "Repay"; id: Hex; assets: bigint; shares: bigint; trim?: boolean }
  | {
      event: "Liquidate";
      id: Hex;
      caller: Address;
      repaidAssets: bigint;
      repaidShares: bigint;
      seizedAssets: bigint;
      badDebtAssets: bigint;
      badDebtShares: bigint;
    }
  | { event: "SetAuthorization"; authorized: boolean };

/** `holder`: whose position the event changed (the wallet, or its skate9 account). Absent means one holder. */
export type MorphoLog = { txHash: Hex; blockNumber: bigint; logIndex: number; holder?: Address } & MorphoEvent;

const empty = (p: PositionState) => p.collateral === 0n && p.borrowShares === 0n;

/** Pure: group logs into activity, oldest first. Logs for markets not in `markets` are ignored. */
export function buildActivity(logs: MorphoLog[], markets: SkateMarket[]): ActivityItem[] {
  const byId = new Map(markets.map((m) => [m.id.toLowerCase(), m]));
  const sorted = [...logs].sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
  );

  // Group by tx + holder + market (authorization is its own group), keeping first-seen order.
  const groups = new Map<string, MorphoLog[]>();
  const holderOf = (l: MorphoLog) => (l.holder ?? "").toLowerCase();
  for (const l of sorted) {
    if (l.event !== "SetAuthorization" && !byId.has(l.id.toLowerCase())) continue;
    const key = `${l.txHash}:${holderOf(l)}:${l.event === "SetAuthorization" ? "auth" : l.id.toLowerCase()}`;
    const g = groups.get(key);
    if (g) g.push(l);
    else groups.set(key, [l]);
  }

  const state = new Map<string, PositionState>();
  const items: ActivityItem[] = [];
  for (const g of groups.values()) {
    const first = g[0]!;
    if (first.event === "SetAuthorization") {
      items.push({
        kind: "authorize",
        txHash: first.txHash,
        blockNumber: first.blockNumber,
        collateralDelta: 0n,
        debtDelta: 0n,
        authorized: first.authorized,
      });
      continue;
    }
    const id = first.id.toLowerCase();
    // Each holder's position replays on its own: the wallet's and the account's are separate on Morpho.
    const stateKey = `${holderOf(first)}:${id}`;
    const before = state.get(stateKey) ?? { collateral: 0n, borrowShares: 0n };
    let supplied = 0n;
    let withdrawn = 0n;
    let borrowed = 0n;
    let feeBorrowed = 0n;
    let repaid = 0n;
    let trimmed = false;
    let shares = before.borrowShares;
    let collateral = before.collateral;
    let liquidation: ActivityItem["liquidation"];
    for (const l of g) {
      if (l.event === "SupplyCollateral") {
        supplied += l.assets;
        collateral += l.assets;
      } else if (l.event === "WithdrawCollateral") {
        withdrawn += l.assets;
        collateral -= l.assets;
        if (l.trim) trimmed = true;
      } else if (l.event === "Borrow") {
        borrowed += l.assets;
        if (l.fee) feeBorrowed += l.assets;
        shares += l.shares;
      } else if (l.event === "Repay") {
        repaid += l.assets;
        shares -= l.shares;
        if (l.trim) trimmed = true;
      } else if (l.event === "Liquidate") {
        repaid += l.repaidAssets + l.badDebtAssets;
        shares -= l.repaidShares + l.badDebtShares;
        collateral -= l.seizedAssets;
        liquidation = { liquidator: l.caller, repaid: l.repaidAssets, seized: l.seizedAssets, badDebt: l.badDebtAssets };
      }
    }
    const after = { collateral, borrowShares: shares < 0n ? 0n : shares };
    state.set(stateKey, after);

    let kind: ActivityKind;
    if (liquidation) kind = "liquidation";
    else if (trimmed) kind = "trim";
    else if (feeBorrowed > 0n && borrowed === feeBorrowed && supplied === 0n && withdrawn === 0n && repaid === 0n) kind = "fee";
    else if (borrowed > 0n && supplied > 0n) kind = empty(before) ? "open" : "increase";
    else if (repaid > 0n && withdrawn > 0n) kind = empty(after) ? "close" : "decrease";
    else if (supplied > 0n) kind = "deposit";
    else if (withdrawn > 0n) kind = "withdraw";
    else if (borrowed > 0n) kind = "borrow";
    else kind = "repay";

    items.push({
      kind,
      txHash: first.txHash,
      blockNumber: first.blockNumber,
      market: byId.get(id),
      collateralDelta: supplied - withdrawn - (liquidation?.seized ?? 0n),
      debtDelta: borrowed - repaid,
      ...(feeBorrowed > 0n && { fee: feeBorrowed }),
      before,
      after,
      liquidation,
      ...(first.holder && { holder: first.holder }),
    });
  }
  return foldMoves(items);
}

/**
 * A move into a skate9 account shows on Morpho as the source's position closing and the account's opening in the
 * same transaction (the source is the wallet, or its account on an older version): fold the pair into one "move" entry.
 */
function foldMoves(items: ActivityItem[]): ActivityItem[] {
  const drop = new Set<ActivityItem>();
  for (const out of items) {
    if (drop.has(out) || (out.kind !== "close" && out.kind !== "decrease")) continue;
    const into = items.find(
      (i) =>
        i !== out &&
        !drop.has(i) &&
        i.txHash === out.txHash &&
        i.market?.id === out.market?.id &&
        i.holder?.toLowerCase() !== out.holder?.toLowerCase() &&
        (i.kind === "open" || i.kind === "increase"),
    );
    if (!into) continue;
    into.kind = "move";
    into.before = out.before;
    if (out.holder) into.from = out.holder;
    drop.add(out);
  }
  return items.filter((i) => !drop.has(i));
}

/**
 * Pure: the actions behind the position `holder` holds in `market` now, oldest first, from newest-first activity (as
 * readActivity returns it): everything since the position was last empty, following each move back to the position it
 * came from, on its own market for a move between markets. Another holder's actions in the market are left out, so a
 * third party's deposit on the wallet doesn't end an account position's history, and a holder's position moved out of
 * it ends there (a move takes it all). Without `holder`, every holder's actions in the market count.
 */
export function positionLeg(activity: readonly ActivityItem[], market: Pick<SkateMarket, "id">, holder?: Address): ActivityItem[] {
  const id = market.id.toLowerCase();
  /** A followed position: a holder on a market. */
  const at = (h: string, m: string) => `${h}@${m}`;
  const live = new Set(holder ? [at(holder.toLowerCase(), id)] : []);
  const leg: ActivityItem[] = [];
  // That position was empty before this: nothing older of it belongs to this one.
  const ended = (k: string) => live.delete(k) && live.size === 0;
  /** The position a move came from: its source, on the market it left (its own for a move within one). */
  const source = (i: ActivityItem) => at(i.from!.toLowerCase(), (i.fromMarket?.id ?? i.marketMove?.fromId ?? i.market!.id).toLowerCase());
  for (const i of activity) {
    const mid = i.market?.id.toLowerCase();
    if (!mid) continue;
    const h = holder && i.holder ? i.holder.toLowerCase() : undefined;
    if (h === undefined) {
      if (mid !== id) continue;
      if (i.after && empty(i.after)) break;
      leg.push(i);
      continue;
    }
    const k = at(h, mid);
    if (!live.has(k)) {
      // A move out of a position followed here (its close folded into the move): its older actions went with it.
      if (i.kind === "move" && i.from && ended(source(i))) break;
      continue;
    }
    if (i.after && empty(i.after)) {
      if (ended(k)) break;
      continue;
    }
    leg.push(i);
    if (i.kind === "move" && i.from) live.add(source(i));
    // A move's `before` is its source's; anything else from empty started this position.
    else if (i.before && empty(i.before) && ended(k)) break;
  }
  return leg.reverse();
}

/** eth_getLogs block-range cap on Robinhood Chain's public RPC (other chains: chainProfile's logRange). */
export const LOG_RANGE = chainProfile(robinhoodTestnet.id).logRange;

/**
 * Blocks under the head that every read asks for again, though an earlier read covered them: a lagging RPC node or a
 * short reorg can still change them. About five minutes of Robinhood Chain blocks (other chains: chainProfile's
 * logReorgMargin).
 */
export const LOG_REORG_MARGIN = chainProfile(robinhoodTestnet.id).logReorgMargin;

/** Morpho's PreLiquidationFactory: which contracts it deployed (skate9's trims run through those). */
const preLiquidationFactoryAbi = parseAbi(["function isPreLiquidation(address) view returns (bool)"]);

/** An event's ABI entry, by name. */
const eventIn = (abi: readonly { type: string; name?: string }[], name: string) =>
  abi.find((x): x is AbiEvent => x.type === "event" && x.name === name)!;

/** A log as getLogs returns it, decoded. */
type RawLog = { eventName: string; args: Record<string, unknown>; transactionHash: Hex; blockNumber: bigint; logIndex: number };

/** One log query's logs from block `from` to `done` (the head it last read, less the chain's reorg margin). */
interface LogScan {
  from: bigint;
  done: bigint;
  logs: RawLog[];
}

/**
 * What doesn't change between reads on a client's chain: block timestamps, which callers are PreLiquidations, accounts
 * found deployed (an account stays), retired account factories' fee recipients, and each log query's logs up to a
 * block past reorgs.
 */
interface ChainCache {
  times: Map<bigint, number>;
  preLiquidationFactory: Map<string, Address>;
  isPreLiquidation: Map<string, boolean>;
  deployed: Set<string>;
  feeRecipient: Map<string, string>;
  logs: Map<string, LogScan>;
}
const caches = new WeakMap<object, ChainCache>();
const cacheFor = (client: PublicClient): ChainCache => {
  let c = caches.get(client);
  if (!c) {
    c = {
      times: new Map(),
      preLiquidationFactory: new Map(),
      isPreLiquidation: new Map(),
      deployed: new Set(),
      feeRecipient: new Map(),
      logs: new Map(),
    };
    caches.set(client, c);
  }
  return c;
};

/**
 * getLogs for one event at `address` (with `args`) from `from` to `to`, the chain's log range at a time. A later read
 * from the same block asks only for what's past the last one's head, less the chain's reorg margin; a head below that (a
 * chain started over) reads it all again.
 */
async function scanLogs(
  client: PublicClient,
  q: { address: Address; event: AbiEvent; args?: Record<string, unknown> },
  from: bigint,
  to: bigint,
): Promise<RawLog[]> {
  const scans = cacheFor(client).logs;
  const key = [q.address, q.event.name, ...Object.entries(q.args ?? {}).flat()].join(":").toLowerCase();
  const prior = scans.get(key);
  const kept = prior && prior.from === from && prior.done <= to ? prior : undefined;
  const { logRange, logReorgMargin } = chainProfile(client.chain?.id);
  const fresh: Promise<RawLog[]>[] = [];
  for (let start = kept ? kept.done + 1n : from; start <= to; start += logRange) {
    const end = start + logRange - 1n;
    fresh.push(client.getLogs({ ...q, fromBlock: start, toBlock: end < to ? end : to } as never) as unknown as Promise<RawLog[]>);
  }
  const logs = [...(kept?.logs ?? []), ...(await Promise.all(fresh)).flat()];
  const done = to - logReorgMargin;
  if (done >= from && (!kept || done > kept.done)) scans.set(key, { from, done, logs: logs.filter((l) => l.blockNumber <= done) });
  return logs;
}

/** Account versions before the current one whose accounts may still hold positions: the previous one, then older ones. */
const earlierVersions = (d: SkateDeployment): AccountsDeployment[] =>
  [d.previousAccounts, ...d.olderAccounts].filter((v): v is AccountsDeployment => !!v);

/** The wallet's accounts on earlier skate9 versions that were ever deployed, with their factories. */
async function readEarlierAccounts(
  client: PublicClient,
  d: SkateDeployment,
  user: Address,
): Promise<{ address: Address; factory: Address }[]> {
  const deployed = cacheFor(client).deployed;
  const versions = earlierVersions(d);
  const found = await Promise.all(
    versions.map(async (v) => {
      const address = predictAccount(v, user);
      if (!deployed.has(address.toLowerCase())) {
        const code = await client.getCode({ address });
        if (!code || code === "0x") return null;
        deployed.add(address.toLowerCase());
      }
      return { address, factory: v.factory };
    }),
  );
  return found.filter((a) => a !== null);
}

/** skate9's fee recipient on each of `factories` (cached: only accounts before v7 borrowed fees to it, all retired). */
async function readFeeRecipients(client: PublicClient, factories: Address[]): Promise<Set<string>> {
  const cache = cacheFor(client).feeRecipient;
  const recipients = await Promise.all(
    [...new Set(factories)].map(async (factory) => {
      let r = cache.get(factory.toLowerCase());
      if (r === undefined) {
        r = (await client.readContract({ address: factory, abi: accountFactoryAbi, functionName: "feeRecipient" })).toLowerCase();
        cache.set(factory.toLowerCase(), r);
      }
      return r;
    }),
  );
  return new Set(recipients);
}

/** Which of `callers` are PreLiquidation contracts, by the PreLiquidationFactory `accountFactory` names (cached). */
async function readPreLiquidations(client: PublicClient, accountFactory: Address, callers: Address[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (callers.length === 0) return out;
  const cache = cacheFor(client);
  let factory = cache.preLiquidationFactory.get(accountFactory.toLowerCase());
  if (!factory) {
    factory = await client.readContract({ address: accountFactory, abi: accountFactoryAbi, functionName: "PRE_LIQUIDATION_FACTORY" });
    cache.preLiquidationFactory.set(accountFactory.toLowerCase(), factory);
  }
  if (BigInt(factory) === 0n) return out;
  const plf = factory;
  await Promise.all(
    callers.map(async (caller) => {
      const key = `${plf.toLowerCase()}:${caller.toLowerCase()}`;
      let made = cache.isPreLiquidation.get(key);
      if (made === undefined) {
        made = await client.readContract({ address: plf, abi: preLiquidationFactoryAbi, functionName: "isPreLiquidation", args: [caller] });
        cache.isPreLiquidation.set(key, made);
      }
      if (made) out.add(caller.toLowerCase());
    }),
  );
  return out;
}

/**
 * Fetch and build a user's activity, newest first: the wallet's own positions, its skate9 account's (`account`), and,
 * when asked, its accounts on earlier skate9 versions (`earlierAccounts`: true looks them up, or name them), so a
 * position moved in keeps its history. Several holders can hold the same market: take one position's actions with
 * positionLeg. Scans from the deployment block in LOG_RANGE chunks. Authorization entries are kept only for Skate's
 * adapter. Borrows an account sends to skate9's fee recipient count as fees, and an account's repayments and
 * withdrawals by any PreLiquidation contract (the market's trimmer now or before) as trims. Block timestamps are
 * cached per client.
 */
export async function readActivity(
  client: PublicClient,
  d: SkateDeployment,
  user: Address,
  opts: { fromBlock?: bigint; toBlock?: bigint; account?: Address; earlierAccounts?: boolean | Address[] } = {},
): Promise<ActivityItem[]> {
  const [toBlock, found] = await Promise.all([
    opts.toBlock ?? client.getBlockNumber(),
    opts.earlierAccounts === true ? readEarlierAccounts(client, d, user) : null,
  ]);
  const named = Array.isArray(opts.earlierAccounts) ? opts.earlierAccounts : [];
  const earlier = found ? found.map((a) => a.address) : named;
  const fromBlock = opts.fromBlock ?? BigInt(d.deployedAtBlock);

  const lower = (a: Address) => a.toLowerCase();
  const accounts = [...new Map([...(opts.account ? [opts.account] : []), ...earlier].map((a) => [lower(a), a])).values()];
  const isAccount = new Set(accounts.map(lower));
  const ev = (name: string) => eventIn(morphoAbi, name);
  // One holder per query: the public RPC allows a LOG_RANGE span only with one value per indexed arg.
  const queries = [
    ...[user, ...accounts].flatMap((h) => [
      { event: ev("SupplyCollateral"), args: { onBehalf: h } },
      { event: ev("WithdrawCollateral"), args: { onBehalf: h } },
      { event: ev("Borrow"), args: { onBehalf: h } },
      { event: ev("Repay"), args: { onBehalf: h } },
      { event: ev("Liquidate"), args: { borrower: h } },
    ]),
    { event: ev("SetAuthorization"), args: { authorizer: user, authorized: d.generalAdapter1 } },
  ];
  // skate9's fee recipient on the versions of the accounts read: an account's borrows to it are fees (before v7).
  const factories = [
    ...(opts.account && d.accounts ? [d.accounts.factory] : []),
    ...(found ?? (named.length ? earlierVersions(d) : [])).map((a) => a.factory),
  ];
  const [raw, feeRecipients] = await Promise.all([
    Promise.all(queries.map((q) => scanLogs(client, { address: d.morpho, ...q }, fromBlock, toBlock))).then(
      (r) => r.flat() as unknown as (RawLog & { args: Args })[],
    ),
    accounts.length ? readFeeRecipients(client, factories) : new Set<string>(),
  ]);

  // Someone else repaying or withdrawing for an account: a trim, if it's a PreLiquidation contract.
  const callers = new Map<string, Address>();
  for (const { eventName, args: a } of raw) {
    if (eventName !== "Repay" && eventName !== "WithdrawCollateral") continue;
    if (isAccount.has(lower(a.onBehalf)) && !isAccount.has(lower(a.caller))) callers.set(lower(a.caller), a.caller);
  }
  const accountFactory = d.accounts?.factory ?? d.previousAccounts?.factory;
  const trimmers = accountFactory ? await readPreLiquidations(client, accountFactory, [...callers.values()]) : new Set<string>();
  const byTrimmer = (a: Args) => isAccount.has(lower(a.onBehalf)) && trimmers.has(lower(a.caller));

  const logs: MorphoLog[] = raw.map((l) => {
    const a = l.args;
    const base = { txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex, holder: a.onBehalf ?? a.borrower };
    switch (l.eventName) {
      case "SupplyCollateral":
        return { ...base, event: "SupplyCollateral", id: a.id, assets: a.assets! };
      case "WithdrawCollateral":
        return { ...base, event: "WithdrawCollateral", id: a.id, assets: a.assets!, ...(byTrimmer(a) && { trim: true }) };
      case "Borrow": {
        const fee = isAccount.has(lower(a.onBehalf)) && feeRecipients.has(lower(a.receiver));
        return { ...base, event: "Borrow", id: a.id, assets: a.assets!, shares: a.shares!, ...(fee && { fee }) };
      }
      case "Repay":
        return { ...base, event: "Repay", id: a.id, assets: a.assets!, shares: a.shares!, ...(byTrimmer(a) && { trim: true }) };
      case "Liquidate":
        return {
          ...base,
          event: "Liquidate",
          id: a.id,
          caller: a.caller,
          repaidAssets: a.repaidAssets!,
          repaidShares: a.repaidShares!,
          seizedAssets: a.seizedAssets!,
          badDebtAssets: a.badDebtAssets!,
          badDebtShares: a.badDebtShares!,
        };
      default:
        return { ...base, event: "SetAuthorization", authorized: a.newIsAuthorized };
    }
  });

  // The accounts that can have moved a position between markets (v12 on): the current one, and earlier ones of a
  // version that could (named ones only once the current version is past 12).
  const versionOf = new Map(earlierVersions(d).map((v) => [lower(v.factory), v.version]));
  const movers = [
    ...(opts.account && (d.accounts?.version ?? 0) >= MOVES_FROM_VERSION ? [opts.account] : []),
    ...(found
      ? found.filter((a) => (versionOf.get(lower(a.factory)) ?? 0) >= MOVES_FROM_VERSION).map((a) => a.address)
      : (d.accounts?.version ?? 0) > MOVES_FROM_VERSION
        ? named
        : []),
  ];
  let items = buildActivity(logs, d.markets);
  if (accounts.length) {
    const [fees, chunks, moves] = await Promise.all([
      Promise.all(accounts.map((a) => readFeeEvents(client, a, fromBlock, toBlock))),
      Promise.all(accounts.map((a) => readChunkEvents(client, a, fromBlock, toBlock))),
      // Only accounts from v12 report moves between markets: an older one has no such logs to ask for.
      Promise.all(movers.map((a) => readMarketMoveEvents(client, a, fromBlock, toBlock))),
    ]);
    items = applyMarketMoves(items, moves.flat(), d.markets);
    items = applyFees(items, fees.flat());
    items = foldChunks(items, chunks.flat().sort(byPosition));
  }
  const times = cacheFor(client).times;
  const missing = [...new Set(items.map((i) => i.blockNumber))].filter((n) => !times.has(n));
  await Promise.all(missing.map(async (n) => times.set(n, Number((await client.getBlock({ blockNumber: n })).timestamp))));
  for (const i of items) i.timestamp = times.get(i.blockNumber);
  return items.reverse();
}

/** A Morpho event's decoded args, as readActivity reads them. */
type Args = Record<string, bigint> & {
  id: Hex;
  caller: Address;
  onBehalf: Address;
  borrower: Address;
  receiver: Address;
  newIsAuthorized: boolean;
};

const byPosition = (a: { blockNumber: bigint; logIndex: number }, b: { blockNumber: bigint; logIndex: number }) =>
  a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1;

/** A move between markets, as an account reports it (MarketMigrated), with the transaction it was in. */
export interface MarketMoveEvent {
  /** The account that moved it in (emitted the event). */
  account: Address;
  fromId: Hex;
  toId: Hex;
  source: Address;
  collateral: bigint;
  debt: bigint;
  sold: bigint;
  received: bigint;
  pulledLoan: bigint;
  pulledCollateral: bigint;
  borrowed: bigint;
  txHash: Hex;
}

/** The first account version that moves positions between markets (migrateMarket, MarketMigrated). */
const MOVES_FROM_VERSION = 12;

async function readMarketMoveEvents(client: PublicClient, account: Address, from: bigint, to: bigint): Promise<MarketMoveEvent[]> {
  const ev = eventIn(accountAbi, "MarketMigrated");
  const raw = (await scanLogs(client, { address: account, event: ev }, from, to)) as unknown as {
    args: Record<string, bigint> & { from: Hex; to: Hex; source: Address };
    transactionHash: Hex;
  }[];
  return raw.map((l) => ({
    account,
    fromId: l.args.from,
    toId: l.args.to,
    source: l.args.source,
    collateral: l.args.collateral!,
    debt: l.args.debt!,
    sold: l.args.collateralSold!,
    received: l.args.loanReceived!,
    pulledLoan: l.args.loanPulled!,
    pulledCollateral: l.args.collateralPulled!,
    borrowed: l.args.borrowed!,
    txHash: l.transactionHash,
  }));
}

/**
 * Pure: fold each move between markets (oldest-first items) into one "move" entry on the market it entered: the
 * account's entry there in that transaction takes kind "move", `from` (the source), `fromMarket`, the source's
 * `before` and the event's figures (`marketMove`), and the source's entry on the market it left (its close) is dropped.
 * Fees reported in the same transaction land on the move (they're on the market entered). `markets` names the keys.
 */
export function applyMarketMoves(items: ActivityItem[], events: MarketMoveEvent[], markets: readonly SkateMarket[]): ActivityItem[] {
  const byId = new Map(markets.map((m) => [m.id.toLowerCase(), m]));
  const keyOf = (id: Hex) => {
    const m = byId.get(id.toLowerCase());
    return m ? (m.key ?? m.symbol) : undefined;
  };
  const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
  const drop = new Set<ActivityItem>();
  for (const e of events) {
    const into = items.find(
      (i) => !drop.has(i) && i.txHash === e.txHash && same(i.market?.id, e.toId) && (!i.holder || same(i.holder, e.account)),
    );
    if (!into) continue;
    const out = items.find(
      (i) =>
        i !== into && !drop.has(i) && i.txHash === e.txHash && same(i.market?.id, e.fromId) && (!i.holder || same(i.holder, e.source)),
    );
    const fromKey = keyOf(e.fromId);
    const toKey = keyOf(e.toId);
    into.kind = "move";
    into.from = e.source;
    const fromMarket = byId.get(e.fromId.toLowerCase());
    if (fromMarket) into.fromMarket = fromMarket;
    into.marketMove = {
      fromId: e.fromId,
      toId: e.toId,
      ...(fromKey !== undefined && { fromKey }),
      ...(toKey !== undefined && { toKey }),
      source: e.source,
      collateral: e.collateral,
      debt: e.debt,
      sold: e.sold,
      received: e.received,
      pulledLoan: e.pulledLoan,
      pulledCollateral: e.pulledCollateral,
      borrowed: e.borrowed,
    };
    if (out) {
      into.before = out.before;
      drop.add(out);
    }
  }
  return items.filter((i) => !drop.has(i));
}

/** skate9's fee as a v7+ account reports it (SkateAccount.FeeCharged). */
export interface FeeEvent {
  id: Hex;
  token: Address;
  amount: bigint;
  txHash: Hex;
}

async function readFeeEvents(client: PublicClient, account: Address, from: bigint, to: bigint): Promise<FeeEvent[]> {
  const ev = eventIn(accountAbi, "FeeCharged");
  const raw = (await scanLogs(client, { address: account, event: ev }, from, to)) as unknown as {
    args: { id: Hex; token: Address; amount: bigint };
    transactionHash: Hex;
  }[];
  return raw.map((l) => ({ id: l.args.id, token: l.args.token, amount: l.args.amount, txHash: l.transactionHash }));
}

/**
 * Pure: put each transaction's reported fees on its entry (same transaction and market): USDG in `fee`, the asset in
 * `feeCollateral`. They replace the fee read from borrows, which they include.
 */
export function applyFees(items: ActivityItem[], events: FeeEvent[]): ActivityItem[] {
  const seen = new Set<ActivityItem>();
  for (const e of events) {
    const item = items.find((i) => i.txHash === e.txHash && i.market?.id.toLowerCase() === e.id.toLowerCase());
    if (!item) continue;
    if (!seen.has(item)) {
      seen.add(item);
      delete item.fee;
    }
    if (e.token.toLowerCase() === item.market!.loan.address.toLowerCase()) item.fee = (item.fee ?? 0n) + e.amount;
    else item.feeCollateral = (item.feeCollateral ?? 0n) + e.amount;
  }
  return items;
}

/** A chunk order's event, as an account reports it (OrderPlaced, ChunkFilled, OrderEnded). */
export interface ChunkEvent {
  kind: "placed" | "filled" | "ended";
  id: Hex;
  /** The account that emitted it. */
  account?: Address;
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  chunks?: number;
  chunk?: number;
  amountIn?: bigint;
  collateral?: bigint;
  /** An ended order's refunded deposit. */
  refunded?: bigint;
}

async function readChunkEvents(client: PublicClient, account: Address, from: bigint, to: bigint): Promise<ChunkEvent[]> {
  const ev = (name: string) => eventIn(accountAbi, name);
  const raw = (
    await Promise.all(["OrderPlaced", "ChunkFilled", "OrderEnded"].map((name) => scanLogs(client, { address: account, event: ev(name) }, from, to)))
  ).flat() as unknown as (RawLog & { args: Record<string, bigint> & { id: Hex } })[];
  return raw
    .map((l): ChunkEvent => {
      const base = { id: l.args.id, account, txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex };
      return l.eventName === "OrderPlaced"
        ? { ...base, kind: "placed", chunks: Number(l.args.chunks) }
        : l.eventName === "OrderEnded"
          ? { ...base, kind: "ended", refunded: l.args.refunded }
          : { ...base, kind: "filled", chunk: Number(l.args.chunk), amountIn: l.args.amountIn, collateral: l.args.collateralBought };
    })
    .sort(byPosition);
}

/**
 * Pure: fold each chunk order's transactions into the entry of the transaction that placed it (oldest-first items and
 * events in, oldest-first out). The entry keeps the first kind (open or increase) and block, sums the deltas, lists the
 * chunks, and keeps each later fill's own block and deltas (`chunks.fills`).
 */
export function foldChunks(items: ActivityItem[], events: ChunkEvent[]): ActivityItem[] {
  const out = [...items];
  const drop = new Set<ActivityItem>();
  const sameAccount = (a: Address | undefined, b: Address | undefined) => !a || !b || a.toLowerCase() === b.toLowerCase();
  for (const [k, placed] of events.entries()) {
    if (placed.kind !== "placed") continue;
    const id = placed.id.toLowerCase();
    // Fills of this order: from its own transaction up to the next order on the same market.
    const fills: ChunkEvent[] = [];
    let ended = false;
    let refunded: bigint | undefined;
    for (const e of events.slice(k)) {
      if (e.id.toLowerCase() !== id || !sameAccount(e.account, placed.account)) continue;
      if (e.kind === "placed" && e !== placed) break;
      if (e.kind === "filled") fills.push(e);
      if (e.kind === "ended") {
        ended = true;
        refunded = e.refunded;
        break;
      }
    }
    const ofOrder = (i: ActivityItem) => i.market?.id.toLowerCase() === id && sameAccount(i.holder, placed.account);
    const head = out.find((i) => i.txHash === placed.txHash && ofOrder(i));
    if (!head) continue;
    const parts: ChunkPart[] = fills.map((f) => ({ chunk: f.chunk!, txHash: f.txHash, amountIn: f.amountIn!, collateral: f.collateral! }));
    const folded: ChunkFill[] = [];
    for (const f of fills) {
      if (f.txHash === placed.txHash) continue;
      const item = out.find((i) => i.txHash === f.txHash && ofOrder(i));
      if (!item || drop.has(item)) continue;
      head.collateralDelta += item.collateralDelta;
      head.debtDelta += item.debtDelta;
      if (item.fee) head.fee = (head.fee ?? 0n) + item.fee;
      if (item.feeCollateral) head.feeCollateral = (head.feeCollateral ?? 0n) + item.feeCollateral;
      head.after = item.after;
      folded.push({
        blockNumber: item.blockNumber,
        collateralDelta: item.collateralDelta,
        debtDelta: item.debtDelta,
        fee: item.fee ?? 0n,
        feeCollateral: item.feeCollateral ?? 0n,
      });
      drop.add(item);
    }
    head.chunks = { total: placed.chunks!, parts, ended, fills: folded, ...(refunded && { refunded }) };
  }
  return out.filter((i) => !drop.has(i));
}
