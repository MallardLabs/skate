import type { Address, Hex, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { predictAccount } from "../src/account";
import {
  applyFees,
  buildActivity,
  foldChunks,
  LOG_RANGE,
  LOG_REORG_MARGIN,
  positionLeg,
  readActivity,
  type ChunkEvent,
  type MorphoEvent,
  type MorphoLog,
} from "../src/activity";
import { getDeployment, getMarket, type SkateDeployment, type SkateMarket } from "../src/deployments";

const ID = "0xe8909407ec7fd0f4fdfa0882d41d4f656e5258d2ddcfe44c55ac5692dc36e782" as const;
const OTHER = "0x857e2aa49c06e23d87f4f7f44d05547f16e5b12af999d3a7b299c437621c05f9" as const;
const market = { symbol: "NVDA", id: ID } as unknown as SkateMarket;
const E18 = 10n ** 18n;
const USDG = 10n ** 6n;
const SH = 10n ** 12n; // Morpho borrow shares carry 6 extra decimals of virtual shares.

let block = 100n;
let tx = 0;
/** One transaction's logs, in emission order. */
const txLogs = (...logs: MorphoEvent[]): MorphoLog[] => {
  block += 10n;
  const txHash = `0x${(++tx).toString(16).padStart(64, "0")}` as const;
  return logs.map((l, i) => ({ ...l, txHash, blockNumber: block, logIndex: i }) as MorphoLog);
};

describe("buildActivity", () => {
  it("turns Skate bundles into open → increase → decrease → close, replaying the position", () => {
    const logs = [
      // Open: authorization rides in the bundle, then supply + borrow + re-supplied swap surplus.
      ...txLogs(
        { event: "SetAuthorization", authorized: true },
        { event: "SupplyCollateral", id: ID, assets: 2n * E18 },
        { event: "Borrow", id: ID, assets: 238n * USDG, shares: 238n * SH },
        { event: "SupplyCollateral", id: ID, assets: E18 / 1000n },
      ),
      ...txLogs({ event: "SupplyCollateral", id: ID, assets: E18 }, { event: "Borrow", id: ID, assets: 100n * USDG, shares: 100n * SH }),
      ...txLogs({ event: "Repay", id: ID, assets: 50n * USDG, shares: 50n * SH }, { event: "WithdrawCollateral", id: ID, assets: E18 / 2n }),
      ...txLogs(
        { event: "Repay", id: ID, assets: 288n * USDG, shares: 288n * SH },
        { event: "WithdrawCollateral", id: ID, assets: 2n * E18 + E18 / 2n + E18 / 1000n },
      ),
    ];
    const items = buildActivity(logs, [market]);
    expect(items.map((i) => i.kind)).toEqual(["authorize", "open", "increase", "decrease", "close"]);
    const open = items[1]!;
    expect(open.collateralDelta).toBe(2n * E18 + E18 / 1000n);
    expect(open.debtDelta).toBe(238n * USDG);
    expect(open.before).toEqual({ collateral: 0n, borrowShares: 0n });
    expect(items[3]!.debtDelta).toBe(-50n * USDG);
    expect(items[4]!.after).toEqual({ collateral: 0n, borrowShares: 0n });
  });

  it("records a liquidation with what was seized and repaid", () => {
    const logs = [
      ...txLogs({ event: "SupplyCollateral", id: ID, assets: 30n * E18 }, { event: "Borrow", id: ID, assets: 2001n * USDG, shares: 2001n * SH }),
      ...txLogs({
        event: "Liquidate",
        id: ID,
        caller: "0x819e87225d00e6DaCf98A3abe158218f5570b688",
        repaidAssets: 2001n * USDG,
        repaidShares: 2001n * SH,
        seizedAssets: 25n * E18,
        badDebtAssets: 0n,
        badDebtShares: 0n,
      }),
    ];
    const [, liq] = buildActivity(logs, [market]);
    expect(liq!.kind).toBe("liquidation");
    expect(liq!.collateralDelta).toBe(-25n * E18);
    expect(liq!.debtDelta).toBe(-2001n * USDG);
    expect(liq!.after).toEqual({ collateral: 5n * E18, borrowShares: 0n });
    expect(liq!.liquidation?.seized).toBe(25n * E18);
  });

  it("labels single-sided actions and ignores markets it doesn't know", () => {
    const logs = [
      ...txLogs({ event: "SupplyCollateral", id: ID, assets: E18 }),
      ...txLogs({ event: "SupplyCollateral", id: OTHER, assets: E18 }),
      ...txLogs({ event: "Borrow", id: ID, assets: 10n * USDG, shares: 10n * SH }),
      ...txLogs({ event: "Repay", id: ID, assets: 10n * USDG, shares: 10n * SH }),
      ...txLogs({ event: "WithdrawCollateral", id: ID, assets: E18 }),
    ];
    expect(buildActivity(logs, [market]).map((i) => i.kind)).toEqual(["deposit", "borrow", "repay", "withdraw"]);
  });

  it("sorts out-of-order logs before replaying", () => {
    const logs = [
      ...txLogs({ event: "SupplyCollateral", id: ID, assets: E18 }, { event: "Borrow", id: ID, assets: USDG, shares: SH }),
      ...txLogs({ event: "SupplyCollateral", id: ID, assets: E18 }, { event: "Borrow", id: ID, assets: USDG, shares: SH }),
    ].reverse();
    expect(buildActivity(logs, [market]).map((i) => i.kind)).toEqual(["open", "increase"]);
  });
});

describe("foldChunks", () => {
  const ACCOUNT = "0x00000000000000000000000000000000000000c2" as Address;
  const usdc = { ...market, loan: { address: "0x00000000000000000000000000000000000000d5" } } as unknown as SkateMarket;

  // A chunk order's fills land at different prices: a cost basis has to price each at its own block, so the entry
  // they fold into keeps each fill's block and deltas next to the totals.
  it("keeps each folded fill's block and deltas on the order's entry", () => {
    const fill = (k: number) =>
      txLogs(
        { event: "SupplyCollateral", id: ID, assets: BigInt(k) * E18 },
        { event: "Borrow", id: ID, assets: 100n * BigInt(k) * USDG, shares: 100n * BigInt(k) * SH },
      ).map((l) => ({ ...l, holder: ACCOUNT }));
    const [first, second, third] = [fill(1), fill(2), fill(3)];
    const items = buildActivity([...first, ...second, ...third], [usdc]);
    applyFees(items, [{ id: ID, token: usdc.loan.address, amount: 7n, txHash: second[0]!.txHash }]);
    const ev = (kind: ChunkEvent["kind"], l: MorphoLog, extra: Partial<ChunkEvent> = {}): ChunkEvent => ({
      kind,
      id: ID,
      txHash: l.txHash,
      blockNumber: l.blockNumber,
      logIndex: 10,
      account: ACCOUNT,
      ...extra,
    });
    const events = [
      ev("placed", first[0]!, { chunks: 3, logIndex: 9 }),
      ev("filled", first[0]!, { chunk: 1, amountIn: 1n, collateral: E18 }),
      ev("filled", second[0]!, { chunk: 2, amountIn: 2n, collateral: 2n * E18 }),
      ev("filled", third[0]!, { chunk: 3, amountIn: 3n, collateral: 3n * E18 }),
      ev("ended", third[0]!, { logIndex: 11 }),
    ];
    const [order, ...rest] = foldChunks(items, events);
    expect(rest).toEqual([]);
    expect(order!.blockNumber).toBe(first[0]!.blockNumber);
    expect(order!.collateralDelta).toBe(6n * E18);
    expect(order!.debtDelta).toBe(600n * USDG);
    expect(order!.fee).toBe(7n);
    expect(order!.chunks!.parts).toHaveLength(3);
    expect(order!.chunks!.ended).toBe(true);
    expect(order!.chunks!.fills).toEqual([
      { blockNumber: second[0]!.blockNumber, collateralDelta: 2n * E18, debtDelta: 200n * USDG, fee: 7n, feeCollateral: 0n },
      { blockNumber: third[0]!.blockNumber, collateralDelta: 3n * E18, debtDelta: 300n * USDG, fee: 0n, feeCollateral: 0n },
    ]);
    expect(order!.chunks!.refunded).toBeUndefined();
  });

  // v11: a guard that names another pool ends older orders at their next fill (the account refunds the deposit, as a
  // delisting does). The entry says it stopped, and what came back.
  it("keeps what an order that ended early refunded (2026-10-29 S-02)", () => {
    const first = txLogs(
      { event: "SupplyCollateral", id: ID, assets: E18 },
      { event: "Borrow", id: ID, assets: 100n * USDG, shares: 100n * SH },
    ).map((l) => ({ ...l, holder: ACCOUNT }));
    const items = buildActivity(first, [usdc]);
    const at = { id: ID, txHash: first[0]!.txHash, blockNumber: first[0]!.blockNumber, account: ACCOUNT };
    const events: ChunkEvent[] = [
      { ...at, kind: "placed", chunks: 3, logIndex: 9 },
      { ...at, kind: "filled", chunk: 1, amountIn: 1n, collateral: E18, logIndex: 10 },
      // The fill that found the pool replaced: no ChunkFilled, only OrderEnded, in the keeper's transaction.
      { id: ID, txHash: `0x${"ee".repeat(32)}`, blockNumber: first[0]!.blockNumber + 5n, account: ACCOUNT, kind: "ended", refunded: 200n * USDG, logIndex: 0 },
    ];
    const [order] = foldChunks(items, events);
    expect(order!.chunks).toMatchObject({ total: 3, ended: true, refunded: 200n * USDG });
    expect(order!.chunks!.parts).toHaveLength(1);
  });
});

describe("positionLeg", () => {
  const WALLET = "0x00000000000000000000000000000000000000a1" as Address;
  const PREV = "0x00000000000000000000000000000000000000b1" as Address;
  const ACCOUNT = "0x00000000000000000000000000000000000000c2" as Address;
  const as = (holder: Address, logs: MorphoLog[]) => logs.map((l) => ({ ...l, holder }));
  const open = (holder: Address) =>
    as(holder, txLogs({ event: "SupplyCollateral", id: ID, assets: 30n * E18 }, { event: "Borrow", id: ID, assets: 2000n * USDG, shares: 2000n * SH }));
  // SkateAccount.migrate: the source's position closes and the account's opens, in one transaction.
  const move = (from: Address, to: Address) => {
    const logs = txLogs(
      { event: "Repay", id: ID, assets: 2000n * USDG, shares: 2000n * SH },
      { event: "WithdrawCollateral", id: ID, assets: 30n * E18 },
      { event: "SupplyCollateral", id: ID, assets: 30n * E18 },
      { event: "Borrow", id: ID, assets: 2000n * USDG, shares: 2000n * SH },
    );
    return [...as(from, logs.slice(0, 2)), ...as(to, logs.slice(2))];
  };
  const deposit = (holder: Address, assets: bigint) => as(holder, txLogs({ event: "SupplyCollateral", id: ID, assets }));

  // The move folds the source's close away: a wei on the source later starts a new position there, not one that
  // carries the moved position's open.
  it("ends a holder's leg where it moved its position out", () => {
    const logs = [...open(WALLET), ...move(WALLET, ACCOUNT), ...deposit(WALLET, 1n)];
    const items = buildActivity(logs, [market]).reverse();
    const blocks = (h: Address) => positionLeg(items, market, h).map((i) => i.blockNumber);
    expect(blocks(WALLET)).toEqual([logs.at(-1)!.blockNumber]);
    expect(blocks(ACCOUNT)).toEqual([logs[0]!.blockNumber, logs[2]!.blockNumber]);
  });

  it("follows a chain of moves back to the first open", () => {
    const logs = [...open(WALLET), ...move(WALLET, PREV), ...move(PREV, ACCOUNT), ...deposit(WALLET, 1n), ...deposit(ACCOUNT, E18)];
    const items = buildActivity(logs, [market]).reverse();
    expect(positionLeg(items, market, WALLET).map((i) => i.kind)).toEqual(["deposit"]);
    expect(positionLeg(items, market, PREV)).toEqual([]);
    expect(positionLeg(items, market, ACCOUNT).map((i) => [i.kind, i.holder])).toEqual([
      ["open", WALLET],
      ["move", PREV],
      ["move", ACCOUNT],
      ["deposit", ACCOUNT],
    ]);
  });
});

describe("readActivity", () => {
  const d = getDeployment(46630);
  const nvda = getMarket(d, "NVDA");
  const USER = "0x00000000000000000000000000000000000000a1" as Address;
  const ACCOUNT = "0x00000000000000000000000000000000000000c2" as Address;
  const PREV = predictAccount(d.previousAccounts!, USER); // the wallet's previous-version account
  // A version before that, whose accounts may still hold positions.
  const olderVersion = {
    factory: "0x00000000000000000000000000000000000000f6" as Address,
    implementation: "0x00000000000000000000000000000000000000f7" as Address,
    version: 7,
  } as NonNullable<SkateDeployment["accounts"]>;
  const OLDER = predictAccount(olderVersion, USER);
  const PL_FACTORY = "0x00000000000000000000000000000000000000f1" as Address;
  const OLD_PL = "0x00000000000000000000000000000000000000d1" as Address; // a PreLiquidation since rotated out
  const CUR_PL = "0x00000000000000000000000000000000000000d2" as Address; // today's preLiquidationOf
  const STRANGER = "0x00000000000000000000000000000000000000e9" as Address;
  const FEE_RECIPIENT = "0x00000000000000000000000000000000000000fe" as Address;
  const B = BigInt(d.deployedAtBlock);
  // MarketMigrated, asked of the current account once it's a version that moves between markets (v12 on).
  const moveQueries = d.accounts!.version >= 12 ? 1 : 0;
  const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

  interface Log {
    address: string;
    eventName: string;
    args: Record<string, unknown>;
    transactionHash: Hex;
    blockNumber: bigint;
    logIndex: number;
  }
  /** An eth_getLogs filter: any of the addresses, any of the events, and per indexed arg any of the values. */
  interface LogQuery {
    address: Address | Address[];
    event?: { name: string };
    events?: { name: string }[];
    args?: Record<string, unknown>;
    fromBlock: bigint;
    toBlock: bigint;
  }
  const anyOf = (want: unknown, got: unknown) => [want].flat().some((w) => String(w).toLowerCase() === String(got).toLowerCase());

  /** A client serving `logs` to getLogs (by address, event and indexed args) up to `chain.head`, counting some reads. */
  function fakeClient(logs: Log[], deployed: Address[] = [PREV, OLDER, ACCOUNT]) {
    const stats = { getBlock: 0, getCode: 0, feeRecipient: 0, getLogs: 0, lists: 0 };
    const chain = { head: B + 100_000n };
    const asked: LogQuery[] = [];
    const client = {
      getBlockNumber: async () => chain.head,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
        stats.getBlock++;
        return { timestamp: 1_700_000_000n + blockNumber };
      },
      getCode: async ({ address }: { address: Address }) => {
        stats.getCode++;
        return deployed.includes(address) ? "0x6080" : undefined;
      },
      readContract: async ({ address, functionName, args = [] }: { address: Address; functionName: string; args?: unknown[] }) => {
        if (functionName === "feeRecipient") {
          stats.feeRecipient++;
          return FEE_RECIPIENT;
        }
        if (functionName === "preLiquidationOf") return CUR_PL;
        if (functionName === "PRE_LIQUIDATION_FACTORY") return PL_FACTORY;
        if (functionName === "isPreLiquidation" && address === PL_FACTORY) return [OLD_PL, CUR_PL].includes(args[0] as Address);
        throw new Error(`unexpected read ${functionName}`);
      },
      getLogs: async (q: LogQuery) => {
        const { address, event, events = [event!], args = {}, fromBlock, toBlock } = q;
        stats.getLogs++;
        asked.push(q);
        if (Array.isArray(address) || events.length > 1 || Object.values(args).some(Array.isArray)) stats.lists++;
        return logs.filter(
          (l) =>
            anyOf(address, l.address) &&
            events.some((e) => e.name === l.eventName) &&
            l.blockNumber >= fromBlock &&
            l.blockNumber <= toBlock &&
            Object.entries(args).every(([k, v]) => anyOf(v, l.args[k])),
        );
      },
    } as unknown as PublicClient;
    return { client, stats, chain, asked };
  }

  let logIndex = 0;
  const log = (address: Address, eventName: string, tx: number, blockNumber: bigint, args: Record<string, unknown>): Log => ({
    address: address.toLowerCase(),
    eventName,
    args: { id: nvda.id, ...args },
    transactionHash: hash(tx),
    blockNumber,
    logIndex: logIndex++,
  });
  const COLL = 30n * E18;
  const DEBT = 2_000n * USDG;
  const open = (holder: Address, tx: number, block: bigint) => [
    log(d.morpho, "SupplyCollateral", tx, block, { caller: holder, onBehalf: holder, assets: COLL }),
    log(d.morpho, "Borrow", tx, block, { caller: holder, onBehalf: holder, receiver: holder, assets: DEBT, shares: DEBT * 10n ** 6n }),
  ];
  // SkateAccount.migrate: the new account repays and withdraws the old one's position and opens it on itself.
  const move = (from: Address, to: Address, tx: number, block: bigint) => [
    log(d.morpho, "Repay", tx, block, { caller: to, onBehalf: from, assets: DEBT, shares: DEBT * 10n ** 6n }),
    log(d.morpho, "WithdrawCollateral", tx, block, { caller: to, onBehalf: from, receiver: to, assets: COLL }),
    ...open(to, tx, block),
  ];
  const trim = (holder: Address, by: Address, tx: number, block: bigint) => [
    log(d.morpho, "Repay", tx, block, { caller: by, onBehalf: holder, assets: 100n * USDG, shares: 100n * USDG * 10n ** 6n }),
    log(d.morpho, "WithdrawCollateral", tx, block, { caller: by, onBehalf: holder, receiver: by, assets: E18 }),
  ];

  // The app's cost basis walks a market's activity whatever its holder: an earlier account's position in the same
  // market would mix into the current one's until it follows each holder's leg, so they're read only when asked.
  it("reads the wallet's earlier accounts only when asked", async () => {
    const { client, stats } = fakeClient([...open(PREV, 1, B + 1_000n), ...open(ACCOUNT, 2, B + 2_000n)]);
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    expect(items.map((i) => [i.kind, i.holder])).toEqual([["open", ACCOUNT]]);
    expect(stats.getCode).toBe(0);
    const all = await readActivity(client, d, USER, { account: ACCOUNT, earlierAccounts: true });
    expect(all.map((i) => [i.kind, i.holder])).toEqual([
      ["open", ACCOUNT],
      ["open", PREV],
    ]);
    const given = await readActivity(client, d, USER, { account: ACCOUNT, earlierAccounts: [PREV] });
    expect(given.map((i) => i.holder)).toEqual([ACCOUNT, PREV]);
  });

  // A position opened on the v8 account and moved into the current one keeps the history from before the move.
  it("scans the wallet's previous account, so a moved position keeps its history", async () => {
    const { client } = fakeClient([...open(PREV, 1, B + 1_000n), ...move(PREV, ACCOUNT, 2, B + 3_000n)]);
    const items = await readActivity(client, d, USER, { account: ACCOUNT, earlierAccounts: true });
    expect(items.map((i) => [i.kind, i.holder])).toEqual([
      ["move", ACCOUNT],
      ["open", PREV],
    ]);
    expect(items[0]!.from).toBe(PREV);
    expect(positionLeg(items, nvda, ACCOUNT).map((i) => i.blockNumber)).toEqual([B + 1_000n, B + 3_000n]);
  });

  it("scans accounts on factories older than the previous one", async () => {
    const older = { ...d, olderAccounts: [olderVersion] } as SkateDeployment;
    const { client } = fakeClient([
      ...open(OLDER, 1, B + 1_000n),
      ...move(OLDER, PREV, 2, B + 2_000n),
      ...move(PREV, ACCOUNT, 3, B + 3_000n),
    ]);
    const items = await readActivity(client, older, USER, { account: ACCOUNT, earlierAccounts: true });
    expect(items.map((i) => [i.kind, i.holder])).toEqual([
      ["move", ACCOUNT],
      ["move", PREV],
      ["open", OLDER],
    ]);
    expect(positionLeg(items, nvda, ACCOUNT)).toHaveLength(3);
  });

  it("counts a trim through any PreLiquidation, not only the market's current one", async () => {
    const { client } = fakeClient([
      ...open(ACCOUNT, 1, B + 1_000n),
      ...trim(ACCOUNT, OLD_PL, 2, B + 2_000n),
      ...trim(ACCOUNT, CUR_PL, 3, B + 3_000n),
      ...trim(ACCOUNT, STRANGER, 4, B + 4_000n),
    ]);
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    expect(items.map((i) => i.kind)).toEqual(["decrease", "trim", "trim", "open"]);
  });

  // Anyone can supply collateral on anyone's behalf: a wei on the wallet mustn't hide the account position's history.
  it("leaves another holder's dust deposit out of a position's leg", async () => {
    const { client } = fakeClient([
      ...open(ACCOUNT, 1, B + 1_000n),
      log(d.morpho, "SupplyCollateral", 2, B + 2_000n, { caller: STRANGER, onBehalf: USER, assets: 1n }),
    ]);
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    expect(items[0]!.holder).toBe(USER);
    const leg = positionLeg(items, nvda, ACCOUNT);
    expect(leg.map((i) => i.kind)).toEqual(["open"]);
    expect(leg.at(-1)!.after!.collateral).toBe(COLL);
  });

  // The app re-reads activity every 30 s: an account found once, and its version's fee recipient, aren't asked again,
  // and versions the wallet has no account on cost one code check each.
  it("asks once for what doesn't change between reads", async () => {
    const older = { ...d, olderAccounts: [olderVersion] } as SkateDeployment;
    const { client, stats } = fakeClient([...open(PREV, 1, B + 1_000n)], [PREV, ACCOUNT]);
    await readActivity(client, older, USER, { account: ACCOUNT, earlierAccounts: true });
    expect(stats.getCode).toBe(2);
    expect(stats.feeRecipient).toBe(2); // the current version's and the previous one's: no account on the older one
    await readActivity(client, older, USER, { account: ACCOUNT, earlierAccounts: true });
    expect(stats.getCode).toBe(3); // the older version again, not the previous account
    expect(stats.feeRecipient).toBe(2);
  });

  // Robinhood Chain's public RPC refuses lists of addresses or topic values over more than 100,000 blocks ("send one
  // value per position"), and readActivity scans LOG_RANGE at a time.
  it("asks for one address and one value per indexed arg in each log query", async () => {
    const older = { ...d, olderAccounts: [olderVersion] } as SkateDeployment;
    const { client, stats, chain } = fakeClient([...open(OLDER, 1, B + 1_000n), ...move(OLDER, PREV, 2, B + 2_000n)]);
    chain.head = B + 300_000n;
    const items = await readActivity(client, older, USER, { account: ACCOUNT, earlierAccounts: true });
    expect(items.map((i) => [i.kind, i.holder, i.from])).toEqual([
      ["move", PREV, OLDER],
      ["open", OLDER, undefined],
    ]);
    expect(stats.lists).toBe(0);
    // One range: SupplyCollateral per holder (the wallet and 3 accounts) and SetAuthorization; then, for the two
    // accounts that ever had collateral, the 4 other Morpho position events, FeeCharged and the 3 chunk events.
    expect(stats.getLogs).toBe(4 + 1 + 2 * (4 + 4));
  });

  // Morpho withdraws, lends against, repays and liquidates only what a holder already has: nothing of its positions
  // comes before its first collateral, so the rest is asked from there, and of a holder that never had any, not at all.
  it("asks for a holder's other events only from its first collateral", async () => {
    const { client, asked, chain } = fakeClient([...open(ACCOUNT, 1, B + 3n * LOG_RANGE + 1_000n)]);
    chain.head = B + 3n * LOG_RANGE + 5_000n;
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    expect(items.map((i) => [i.kind, i.holder])).toEqual([["open", ACCOUNT]]);
    const named = (n: string) => asked.filter((q) => q.event?.name === n);
    expect(named("SupplyCollateral")).toHaveLength(2 * 4); // both holders, four LOG_RANGE windows
    expect(named("Borrow").map((q) => [q.args, q.fromBlock])).toEqual([[{ onBehalf: ACCOUNT }, B + 3n * LOG_RANGE + 1_000n]]);
    // Few enough blocks for lists: the account's own events in one query.
    expect(asked.filter((q) => q.events).map((q) => [q.address, q.events!.length])).toEqual([[ACCOUNT, 4 + moveQueries]]);
  });

  it("asks for each block's timestamp once", async () => {
    const logs = [...open(ACCOUNT, 1, B + 1_000n)];
    const { client, stats, chain } = fakeClient(logs);
    await readActivity(client, d, USER, { account: ACCOUNT });
    expect(stats.getBlock).toBe(1);
    for (let k = 0; k < 5; k++) {
      logs.push(log(d.morpho, "SupplyCollateral", 10 + k, chain.head + 1n + BigInt(k), { caller: STRANGER, onBehalf: ACCOUNT, assets: 1n }));
    }
    chain.head += 10n;
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    expect(stats.getBlock).toBe(6);
    await readActivity(client, d, USER, { account: ACCOUNT });
    expect(stats.getBlock).toBe(6);
    expect(items.at(-1)!.timestamp).toBe(1_700_000_000 + Number(B + 1_000n));
  });

  // An RPC that sends each log's block time with it: no block to read then.
  it("takes a block's time from its logs where the RPC sends it", async () => {
    const logs = open(ACCOUNT, 1, B + 1_000n).map((l) => ({ ...l, blockTimestamp: 1_800_000_000n }));
    const { client, stats } = fakeClient(logs);
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    expect(stats.getBlock).toBe(0);
    expect(items[0]!.timestamp).toBe(1_800_000_000);
  });

  // Robinhood Chain's RPC sends the field as zero. Taken as a time it dated every entry 1970 (Activity filed today's
  // under "Earlier" with no time, and a new loop read as held for 20,791 days), so the block is read instead.
  it("reads the block when a log's time comes as zero", async () => {
    const logs = open(ACCOUNT, 1, B + 1_000n).map((l) => ({ ...l, blockTimestamp: 0n }));
    const { client, stats } = fakeClient(logs);
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    expect(stats.getBlock).toBeGreaterThan(0);
    expect(items[0]!.timestamp).toBe(1_700_000_000 + Number(B + 1_000n));
  });

  // The app re-reads activity every 30 s: a later read asks only for the blocks since the last one, less a margin a
  // lagging node or a short reorg could still change.
  it("asks only for the blocks past the last read", async () => {
    const logs = [...open(ACCOUNT, 1, B + 1_000n)];
    const { client, chain, asked } = fakeClient(logs);
    chain.head = B + LOG_RANGE + 5_000n; // two LOG_RANGE windows
    await readActivity(client, d, USER, { account: ACCOUNT });
    // SupplyCollateral for the wallet and the account, and SetAuthorization; then the account's 4 other Morpho events,
    // FeeCharged, the 3 chunk events and moves: the wallet never had collateral.
    const queries = 2 + 1 + 4 + 4 + moveQueries;
    expect(asked).toHaveLength(2 * queries);
    const first = chain.head;
    chain.head += 1_000n;
    logs.push(...trim(ACCOUNT, CUR_PL, 2, first - 10n)); // inside the margin: a node that lagged the first read
    logs.push(log(d.morpho, "SupplyCollateral", 3, first + 500n, { caller: ACCOUNT, onBehalf: ACCOUNT, assets: E18 }));
    asked.length = 0;
    const items = await readActivity(client, d, USER, { account: ACCOUNT });
    // Few enough blocks for lists: SupplyCollateral once for both holders, SetAuthorization, the account's other 4
    // Morpho events, and its own events in one query.
    expect(asked).toHaveLength(1 + 1 + 4 + 1);
    expect(asked.filter((q) => q.event?.name === "SupplyCollateral").map((q) => q.args)).toEqual([{ onBehalf: [USER, ACCOUNT] }]);
    expect(asked.filter((q) => q.events).map((q) => [q.address, q.events!.length])).toEqual([[ACCOUNT, 4 + moveQueries]]);
    expect(asked.filter((q) => q.fromBlock !== first - LOG_REORG_MARGIN + 1n || q.toBlock !== chain.head)).toEqual([]);
    expect(items.map((i) => i.kind)).toEqual(["deposit", "trim", "open"]);
  });

  it("reads from the start again when the chain went back past the last read", async () => {
    const logs = [...open(ACCOUNT, 1, B + 1_000n)];
    const { client, chain, asked } = fakeClient(logs);
    await readActivity(client, d, USER, { account: ACCOUNT });
    chain.head = B + 500n; // a dev chain started over
    logs.length = 0;
    asked.length = 0;
    expect(await readActivity(client, d, USER, { account: ACCOUNT })).toEqual([]);
    expect(asked.filter((q) => q.fromBlock !== B)).toEqual([]);
  });
});
