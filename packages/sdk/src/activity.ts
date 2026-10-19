import type { Address, Hex, PublicClient } from "viem";
import { accountAbi, accountFactoryAbi, morphoAbi } from "./abis";
import type { SkateDeployment, SkateMarket } from "./deployments";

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
  | "move" // a position moved from the wallet into its skate9 account
  | "authorize"; // Morpho authorization of Skate's adapter granted or revoked

/** One filled chunk: the USDG it swapped and the collateral it bought. */
export interface ChunkPart {
  chunk: number;
  txHash: Hex;
  amountIn: bigint;
  collateral: bigint;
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
  /** Whose position changed: the wallet, or its skate9 account. */
  holder?: Address;
  /** A chunk order: every chunk's transaction folded into this one entry. */
  chunks?: { total: number; parts: ChunkPart[]; /** False while the order is still filling. */ ended: boolean };
  before?: PositionState;
  after?: PositionState;
  liquidation?: { liquidator: Address; repaid: bigint; seized: bigint; badDebt: bigint };
  authorized?: boolean;
}

/** The decoded fields of a Morpho event that buildActivity needs. */
export type MorphoEvent =
  | { event: "SupplyCollateral"; id: Hex; assets: bigint }
  /** `trim`: by the market's PreLiquidation contract (a gentle trim). */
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
 * A move into a skate9 account shows on Morpho as the wallet's position closing and the account's opening in the
 * same transaction: fold the pair into one "move" entry.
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
    drop.add(out);
  }
  return items.filter((i) => !drop.has(i));
}

/** eth_getLogs block-range cap on Robinhood Chain's public RPC. */
export const LOG_RANGE = 10_000_000n;

/**
 * Fetch and build a user's activity, newest first: the wallet's own positions and, with `account`, its skate9
 * account's. Scans from the deployment block in LOG_RANGE chunks. Authorization entries are kept only for Skate's
 * adapter. Borrows an account sends to skate9's fee recipient count as fees.
 */
export async function readActivity(
  client: PublicClient,
  d: SkateDeployment,
  user: Address,
  opts: { fromBlock?: bigint; toBlock?: bigint; account?: Address } = {},
): Promise<ActivityItem[]> {
  const toBlock = opts.toBlock ?? (await client.getBlockNumber());
  const fromBlock = opts.fromBlock ?? BigInt(d.deployedAtBlock);
  const ranges: [bigint, bigint][] = [];
  for (let start = fromBlock; start <= toBlock; start += LOG_RANGE) {
    const end = start + LOG_RANGE - 1n;
    ranges.push([start, end < toBlock ? end : toBlock]);
  }

  const ev = (name: string) => morphoAbi.find((x) => x.type === "event" && x.name === name)!;
  const holders = opts.account ? [user, opts.account] : [user];
  const queries = [
    ...holders.flatMap((h) => [
      { event: ev("SupplyCollateral"), args: { onBehalf: h } },
      { event: ev("WithdrawCollateral"), args: { onBehalf: h } },
      { event: ev("Borrow"), args: { onBehalf: h } },
      { event: ev("Repay"), args: { onBehalf: h } },
      { event: ev("Liquidate"), args: { borrower: h } },
    ]),
    { event: ev("SetAuthorization"), args: { authorizer: user, authorized: d.generalAdapter1 } },
  ];
  const feeRecipient =
    opts.account && d.accounts
      ? (await client.readContract({ address: d.accounts.factory, abi: accountFactoryAbi, functionName: "feeRecipient" })).toLowerCase()
      : null;
  // Each market's PreLiquidation contract: its repayments and withdrawals are gentle trims.
  const accounts = d.accounts;
  const trimmers = new Set(
    opts.account && accounts
      ? (
          await Promise.all(
            d.markets.map((m) =>
              client.readContract({ address: accounts.factory, abi: accountFactoryAbi, functionName: "preLiquidationOf", args: [m.id] }),
            ),
          )
        ).map((a) => a.toLowerCase())
      : [],
  );
  const byTrimmer = (caller: Address | undefined) => !!caller && trimmers.has(caller.toLowerCase());

  const raw = (
    await Promise.all(
      ranges.flatMap(([from, to]) =>
        queries.map((q) =>
          client.getLogs({ address: d.morpho, event: q.event, args: q.args, fromBlock: from, toBlock: to } as never),
        ),
      ),
    )
  ).flat() as unknown as { eventName: string; args: Record<string, unknown>; transactionHash: Hex; blockNumber: bigint; logIndex: number }[];

  const logs: MorphoLog[] = raw.map((l) => {
    const a = l.args as never as Record<string, bigint> & {
      id: Hex;
      caller: Address;
      onBehalf: Address;
      borrower: Address;
      receiver: Address;
      newIsAuthorized: boolean;
    };
    const base = { txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex, holder: a.onBehalf ?? a.borrower };
    switch (l.eventName) {
      case "SupplyCollateral":
        return { ...base, event: "SupplyCollateral", id: a.id, assets: a.assets! };
      case "WithdrawCollateral":
        return { ...base, event: "WithdrawCollateral", id: a.id, assets: a.assets!, ...(byTrimmer(a.caller) && { trim: true }) };
      case "Borrow": {
        const fee = !!feeRecipient && !!opts.account && a.onBehalf.toLowerCase() === opts.account.toLowerCase() && a.receiver.toLowerCase() === feeRecipient;
        return { ...base, event: "Borrow", id: a.id, assets: a.assets!, shares: a.shares!, ...(fee && { fee }) };
      }
      case "Repay":
        return { ...base, event: "Repay", id: a.id, assets: a.assets!, shares: a.shares!, ...(byTrimmer(a.caller) && { trim: true }) };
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

  let items = buildActivity(logs, d.markets);
  if (opts.account) {
    items = applyFees(items, await readFeeEvents(client, opts.account, ranges));
    items = foldChunks(items, await readChunkEvents(client, opts.account, ranges));
  }
  const blocks = [...new Set(items.map((i) => i.blockNumber))];
  const times = new Map(
    await Promise.all(blocks.map(async (n) => [n, Number((await client.getBlock({ blockNumber: n })).timestamp)] as const)),
  );
  for (const i of items) i.timestamp = times.get(i.blockNumber);
  return items.reverse();
}

/** skate9's fee as a v7+ account reports it (SkateAccount.FeeCharged). */
export interface FeeEvent {
  id: Hex;
  token: Address;
  amount: bigint;
  txHash: Hex;
}

async function readFeeEvents(client: PublicClient, account: Address, ranges: [bigint, bigint][]): Promise<FeeEvent[]> {
  const ev = accountAbi.find((x) => x.type === "event" && x.name === "FeeCharged")!;
  const raw = (
    await Promise.all(ranges.map(([from, to]) => client.getLogs({ address: account, event: ev, fromBlock: from, toBlock: to } as never)))
  ).flat() as unknown as { args: { id: Hex; token: Address; amount: bigint }; transactionHash: Hex }[];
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

interface ChunkEvent {
  kind: "placed" | "filled" | "ended";
  id: Hex;
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  chunks?: number;
  chunk?: number;
  amountIn?: bigint;
  collateral?: bigint;
}

async function readChunkEvents(client: PublicClient, account: Address, ranges: [bigint, bigint][]): Promise<ChunkEvent[]> {
  const ev = (name: string) => accountAbi.find((x) => x.type === "event" && x.name === name)!;
  const raw = (
    await Promise.all(
      ranges.flatMap(([from, to]) =>
        ["OrderPlaced", "ChunkFilled", "OrderEnded"].map((name) =>
          client.getLogs({ address: account, event: ev(name), fromBlock: from, toBlock: to } as never),
        ),
      ),
    )
  ).flat() as unknown as { eventName: string; args: Record<string, bigint> & { id: Hex }; transactionHash: Hex; blockNumber: bigint; logIndex: number }[];
  return raw
    .map((l): ChunkEvent =>
      l.eventName === "OrderPlaced"
        ? { kind: "placed", id: l.args.id, txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex, chunks: Number(l.args.chunks) }
        : l.eventName === "OrderEnded"
          ? { kind: "ended", id: l.args.id, txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex }
          : {
            kind: "filled",
            id: l.args.id,
            txHash: l.transactionHash,
            blockNumber: l.blockNumber,
            logIndex: l.logIndex,
            chunk: Number(l.args.chunk),
            amountIn: l.args.amountIn,
            collateral: l.args.collateralBought,
          },
    )
    .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

/**
 * Pure: fold each chunk order's transactions into the entry of the transaction that placed it (oldest-first items in,
 * oldest-first out). The entry keeps the first kind (open or increase), sums the deltas and lists the chunks.
 */
export function foldChunks(items: ActivityItem[], events: ChunkEvent[]): ActivityItem[] {
  const out = [...items];
  const drop = new Set<ActivityItem>();
  for (const [k, placed] of events.entries()) {
    if (placed.kind !== "placed") continue;
    const id = placed.id.toLowerCase();
    // Fills of this order: from its own transaction up to the next order on the same market.
    const fills: ChunkEvent[] = [];
    let ended = false;
    for (const e of events.slice(k)) {
      if (e.id.toLowerCase() !== id) continue;
      if (e.kind === "placed" && e !== placed) break;
      if (e.kind === "filled") fills.push(e);
      if (e.kind === "ended") {
        ended = true;
        break;
      }
    }
    const sameMarket = (i: ActivityItem) => i.market?.id.toLowerCase() === id;
    const head = out.find((i) => i.txHash === placed.txHash && sameMarket(i));
    if (!head) continue;
    const parts: ChunkPart[] = fills.map((f) => ({ chunk: f.chunk!, txHash: f.txHash, amountIn: f.amountIn!, collateral: f.collateral! }));
    for (const f of fills) {
      if (f.txHash === placed.txHash) continue;
      const item = out.find((i) => i.txHash === f.txHash && sameMarket(i));
      if (!item) continue;
      head.collateralDelta += item.collateralDelta;
      head.debtDelta += item.debtDelta;
      if (item.fee) head.fee = (head.fee ?? 0n) + item.fee;
      if (item.feeCollateral) head.feeCollateral = (head.feeCollateral ?? 0n) + item.feeCollateral;
      head.after = item.after;
      drop.add(item);
    }
    head.chunks = { total: placed.chunks!, parts, ended };
  }
  return out.filter((i) => !drop.has(i));
}
