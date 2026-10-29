/**
 * An add re-plans on fresh chain state when it's sent, and holds to what the user approved: skate9's fee no higher
 * than the preview showed (A:F-03, B:L-14), the borrow and leverage within a hair of the preview (B:L-13), on the
 * current account only (A:F-04, B:L-18, A:H676), with the plan's LTV ceiling on a v9 account.
 */
import {
  accountAbi,
  accountFactoryAbi,
  planChunks,
  planIncrease,
  predictAccount,
  type AccountHolder,
  type Holder,
  type MarketSnapshot,
  type UserPosition,
} from "@skate/sdk";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { increaseOptions, isCurrentHolder } from "../../lib/skate";
import { buildAdd, chunkAsPlan, maySend, type AddOrder } from "./useTrade";
import { d, EMPTY, nvda, quoter, snapAt } from "./world.testkit";

const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const account: AccountHolder = { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version };
const E18 = 10n ** 18n;
const USDG = 10n ** 6n;

const order = (o: Partial<AddOrder> = {}): AddOrder => ({
  deployment: d,
  market: nvda,
  holder: account,
  asset: "loan",
  amountRaw: 3_000n * USDG,
  lev: 2,
  slip: 30,
  chunked: false,
  shown: { feeBps: 10, borrowAssets: 0n, leverage: 2 },
  ...o,
});
const reads = (snap: MarketSnapshot, position: UserPosition = EMPTY) => ({ snapshot: async () => snap, position: async () => position, quoter });

/** What the preview showed for `o`: the same planner on the snapshot the user saw, as useTrade runs it. */
async function shownFor(o: AddOrder, snap: MarketSnapshot, position: UserPosition = EMPTY): Promise<AddOrder["shown"]> {
  const p = {
    snap,
    position,
    addLoan: o.amountRaw,
    targetLeverage: o.lev,
    slippageBps: o.slip,
    ...increaseOptions(snap),
    tradeFeeBps: snap.tradeFeeBps,
    quoter,
  };
  if (o.chunked) {
    const c = (await planChunks(p))!;
    return { feeBps: snap.tradeFeeBps, borrowAssets: c.first.borrowAssets + c.rest.borrowAssets, leverage: c.preview.metrics.leverage };
  }
  const plan = await planIncrease(p);
  return { feeBps: snap.tradeFeeBps, borrowAssets: plan.args.borrowAssets, leverage: plan.preview.metrics.leverage };
}

const openParams = (data: Hex) => {
  const { functionName, args } = decodeFunctionData({ abi: accountAbi, data });
  if (functionName !== "open" && functionName !== "openChunked") throw new Error(functionName);
  return args[0] as { maxFeeBps: number; borrowAssets: bigint; maxLtv?: bigint };
};

describe("an add signs no more than the fee it showed (A:F-03, B:L-14)", () => {
  it("refuses before sending when the fee went up since the preview", async () => {
    const o = order();
    const shown = await shownFor(o, snapAt(10));
    await expect(buildAdd({ ...o, shown }, reads(snapAt(100)))).rejects.toThrow("skate9's fee went up. Check the new preview.");
  });

  it("signs today's fee as the cap when it's the one shown, or lower", async () => {
    const o = order();
    const shown = await shownFor(o, snapAt(10));
    for (const fresh of [10, 5]) {
      const { tx } = await buildAdd({ ...o, shown }, reads(snapAt(fresh)));
      expect(openParams(tx.data).maxFeeBps).toBe(fresh);
    }
  });

  it("holds a chunk order's first chunk to the shown fee too", async () => {
    const o = order({ chunked: true, amountRaw: 400_000n * USDG });
    const shown = await shownFor(o, snapAt(10));
    await expect(buildAdd({ ...o, shown }, reads(snapAt(100)))).rejects.toThrow("skate9's fee went up. Check the new preview.");
    const { tx } = await buildAdd({ ...o, shown }, reads(snapAt(10)));
    expect(openParams(tx.data).maxFeeBps).toBe(10);
  });
});

describe("an add refuses a fresh plan the preview didn't show (B:L-13)", () => {
  it("sends when the fresh plan matches the preview", async () => {
    const o = order();
    const shown = await shownFor(o, snapAt(10));
    const { tx } = await buildAdd({ ...o, shown }, reads(snapAt(10)));
    expect(tx.to).toBe(account.address);
    expect(openParams(tx.data).borrowAssets).toBe(shown.borrowAssets);
  });

  it("refuses an open sized on collateral the preview never had (a lying or lagging read)", async () => {
    const o = order();
    const shown = await shownFor(o, snapAt(10));
    // The fresh read reports 11.5 NVDA that isn't there: the plan would borrow about three times as much.
    const phantom = { collateral: (115n * E18) / 10n, debt: 0n, borrowShares: 0n };
    await expect(buildAdd({ ...o, shown }, reads(snapAt(10), phantom))).rejects.toThrow("Prices moved. Check the new preview.");
  });

  it("refuses a chunk order whose fresh plan moved past the tolerance", async () => {
    const o = order({ chunked: true, amountRaw: 400_000n * USDG });
    const shown = await shownFor(o, snapAt(10));
    await expect(buildAdd({ ...o, shown }, reads(snapAt(10), { collateral: 1_000n * E18, debt: 0n, borrowShares: 0n }))).rejects.toThrow(
      "Prices moved. Check the new preview.",
    );
  });

  it("carries the plan's LTV ceiling on a v9 account", async () => {
    const d9 = { ...d, accounts: { ...d.accounts!, version: 9 } };
    const v9: AccountHolder = { ...account, version: 9 };
    const snap = { ...snapAt(10), accountVersion: 9 };
    const o = order({ deployment: d9, holder: v9 });
    const shown = await shownFor(o, snap);
    const { tx } = await buildAdd({ ...o, shown }, reads(snap));
    const p = openParams(tx.data);
    const plan = await planIncrease({ snap, position: EMPTY, addLoan: o.amountRaw, targetLeverage: 2, slippageBps: 30, ...increaseOptions(snap), tradeFeeBps: 10, quoter });
    expect(p.maxLtv).toBe(plan.args.maxLtv);
    expect(p.maxLtv! > 0n && p.maxLtv! < nvda.params.lltv).toBe(true);
  });
});

describe("new money goes only to the current account (A:F-04, B:L-18, A:H676)", () => {
  const wallet: Holder = { kind: "wallet", address: owner };
  const previous: AccountHolder = { kind: "account", address: predictAccount(d.previousAccounts!, owner), deployed: true, previous: true, version: 8 };

  it("knows the current holder from any other", () => {
    expect(isCurrentHolder(d, account)).toBe(true);
    expect(isCurrentHolder(d, { ...account, deployed: false })).toBe(true);
    // Dust in the wallet or in an old account someone deployed never takes the open (R1, R2).
    expect(isCurrentHolder(d, wallet)).toBe(false);
    expect(isCurrentHolder(d, previous)).toBe(false);
    // Without accounts, the wallet is where positions live.
    expect(isCurrentHolder({ ...d, accounts: null, previousAccounts: null, olderAccounts: [] }, wallet)).toBe(true);
  });

  it("builds an open only for the current account", async () => {
    for (const h of [wallet, previous]) {
      await expect(buildAdd(order({ holder: h }), reads(snapAt(10)))).rejects.toThrow("Open on the current account. Move this position first.");
    }
  });

  it("opens through the factory before the account exists", async () => {
    const o = order({ holder: { ...account, deployed: false } });
    const { tx } = await buildAdd({ ...o, shown: await shownFor(o, snapAt(10)) }, reads(snapAt(10)));
    expect(tx.to).toBe(d.accounts!.factory);
    expect(decodeFunctionData({ abi: accountFactoryAbi, data: tx.data }).functionName).toBe("createAndCall");
  });

  it("opens Earn's vault market on the account, never through the wallet's bundles (R3)", async () => {
    const sp = d.markets.find((m) => m.symbol === "spUSDG")!;
    await expect(buildAdd(order({ market: sp, holder: wallet }), reads({ ...snapAt(1), market: sp }))).rejects.toThrow(
      "Open on the current account. Move this position first.",
    );
  });
});

describe("a refresh never blocks a trade (A:H674)", () => {
  const other = getAddress("0x00000000000000000000000000000000000000b0");
  const views = (holder: Holder, isPlaceholderData: boolean) => ({ data: { current: { holder } } as never, isPlaceholderData });

  it("sends while the same wallet's positions refresh behind the form", () => {
    // Every snapshot refresh refetches the positions, serving the last answer as a placeholder meanwhile.
    expect(maySend(d, owner, account, views(account, true))).toBe(true);
    expect(maySend(d, owner, account, views(account, false))).toBe(true);
  });

  it("refuses a holder or positions left from another wallet, and any holder but the current one", () => {
    expect(maySend(d, other, account, views(account, false))).toBe(false);
    const theirs: AccountHolder = { ...account, address: predictAccount(d.accounts!, other) };
    expect(maySend(d, owner, account, views(theirs, true))).toBe(false);
    expect(maySend(d, owner, { kind: "wallet", address: owner }, views(account, false))).toBe(false);
  });
});

describe("a chunk order's max slippage counts the first chunk's wider limit (2026-10-29 S-16)", () => {
  it("prices the owner's first chunk at its own limit and the keeper's chunks at theirs", async () => {
    const snap = snapAt(10);
    // No equity cap: the first chunk's limit is maxDev + slippage, above the keeper's tolerance.
    const c = (await planChunks({ snap, position: EMPTY, addLoan: 400_000n * USDG, targetLeverage: 2, tradeFeeBps: 10, quoter }))!;
    expect(c.firstMaxLossBps).toBeGreaterThan(c.rest.maxOracleDeviationBps);
    const firstIn = c.first.routeIn!;
    const plan = chunkAsPlan(c, 0n, 400_000n * USDG, snap.oraclePrice);
    expect(plan.preview.worstCaseSwapCost).toBe((firstIn * BigInt(c.firstMaxLossBps) + (c.totalIn - firstIn) * BigInt(c.rest.maxOracleDeviationBps)) / 10_000n);
    // Every chunk at the keeper's tolerance understated it.
    expect(plan.preview.worstCaseSwapCost).toBeGreaterThan((c.totalIn * BigInt(c.rest.maxOracleDeviationBps)) / 10_000n);
    expect(plan.preview.maxLossBps).toBe(c.firstMaxLossBps);
  });
});
