import type { Address, Hex, PublicClient } from "viem";
import { morphoAbi } from "./abis";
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
  | "authorize"; // Morpho authorization of Skate's adapter granted or revoked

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
  before?: PositionState;
  after?: PositionState;
  liquidation?: { liquidator: Address; repaid: bigint; seized: bigint; badDebt: bigint };
  authorized?: boolean;
}

/** The decoded fields of a Morpho event that buildActivity needs. */
export type MorphoEvent =
  | { event: "SupplyCollateral"; id: Hex; assets: bigint }
  | { event: "WithdrawCollateral"; id: Hex; assets: bigint }
  | { event: "Borrow"; id: Hex; assets: bigint; shares: bigint }
  | { event: "Repay"; id: Hex; assets: bigint; shares: bigint }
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

export type MorphoLog = { txHash: Hex; blockNumber: bigint; logIndex: number } & MorphoEvent;

const empty = (p: PositionState) => p.collateral === 0n && p.borrowShares === 0n;

/** Pure: group logs into activity, oldest first. Logs for markets not in `markets` are ignored. */
export function buildActivity(logs: MorphoLog[], markets: SkateMarket[]): ActivityItem[] {
  const byId = new Map(markets.map((m) => [m.id.toLowerCase(), m]));
  const sorted = [...logs].sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
  );

  // Group by tx + market (authorization is its own group), keeping first-seen order.
  const groups = new Map<string, MorphoLog[]>();
  for (const l of sorted) {
    if (l.event !== "SetAuthorization" && !byId.has(l.id.toLowerCase())) continue;
    const key = `${l.txHash}:${l.event === "SetAuthorization" ? "auth" : l.id.toLowerCase()}`;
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
    const before = state.get(id) ?? { collateral: 0n, borrowShares: 0n };
    let supplied = 0n;
    let withdrawn = 0n;
    let borrowed = 0n;
    let repaid = 0n;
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
      } else if (l.event === "Borrow") {
        borrowed += l.assets;
        shares += l.shares;
      } else if (l.event === "Repay") {
        repaid += l.assets;
        shares -= l.shares;
      } else if (l.event === "Liquidate") {
        repaid += l.repaidAssets + l.badDebtAssets;
        shares -= l.repaidShares + l.badDebtShares;
        collateral -= l.seizedAssets;
        liquidation = { liquidator: l.caller, repaid: l.repaidAssets, seized: l.seizedAssets, badDebt: l.badDebtAssets };
      }
    }
    const after = { collateral, borrowShares: shares < 0n ? 0n : shares };
    state.set(id, after);

    let kind: ActivityKind;
    if (liquidation) kind = "liquidation";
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
      before,
      after,
      liquidation,
    });
  }
  return items;
}

/** eth_getLogs block-range cap on Robinhood Chain's public RPC. */
export const LOG_RANGE = 10_000_000n;

/**
 * Fetch and build a user's activity, newest first. Scans from the deployment block in LOG_RANGE chunks.
 * Authorization entries are kept only for Skate's adapter.
 */
export async function readActivity(
  client: PublicClient,
  d: SkateDeployment,
  user: Address,
  opts: { fromBlock?: bigint; toBlock?: bigint } = {},
): Promise<ActivityItem[]> {
  const toBlock = opts.toBlock ?? (await client.getBlockNumber());
  const fromBlock = opts.fromBlock ?? BigInt(d.deployedAtBlock);
  const ranges: [bigint, bigint][] = [];
  for (let start = fromBlock; start <= toBlock; start += LOG_RANGE) {
    const end = start + LOG_RANGE - 1n;
    ranges.push([start, end < toBlock ? end : toBlock]);
  }

  const ev = (name: string) => morphoAbi.find((x) => x.type === "event" && x.name === name)!;
  const queries = [
    { event: ev("SupplyCollateral"), args: { onBehalf: user } },
    { event: ev("WithdrawCollateral"), args: { onBehalf: user } },
    { event: ev("Borrow"), args: { onBehalf: user } },
    { event: ev("Repay"), args: { onBehalf: user } },
    { event: ev("Liquidate"), args: { borrower: user } },
    { event: ev("SetAuthorization"), args: { authorizer: user, authorized: d.generalAdapter1 } },
  ];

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
    const a = l.args as never as Record<string, bigint> & { id: Hex; caller: Address; newIsAuthorized: boolean };
    const base = { txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex };
    switch (l.eventName) {
      case "SupplyCollateral":
      case "WithdrawCollateral":
        return { ...base, event: l.eventName, id: a.id, assets: a.assets! };
      case "Borrow":
      case "Repay":
        return { ...base, event: l.eventName, id: a.id, assets: a.assets!, shares: a.shares! };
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

  const items = buildActivity(logs, d.markets);
  const blocks = [...new Set(items.map((i) => i.blockNumber))];
  const times = new Map(
    await Promise.all(blocks.map(async (n) => [n, Number((await client.getBlock({ blockNumber: n })).timestamp)] as const)),
  );
  for (const i of items) i.timestamp = times.get(i.blockNumber);
  return items.reverse();
}
