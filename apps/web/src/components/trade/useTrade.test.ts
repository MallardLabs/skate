/**
 * An add re-plans on fresh chain state when it's sent, and holds to what the user approved: skate9's fee no higher
 * than the preview showed (A:F-03, B:L-14), the borrow and leverage within a hair of the preview (B:L-13), on the
 * current account only (A:F-04, B:L-18, A:H676), with the plan's LTV ceiling on a v9 account.
 */
import {
  accountAbi,
  accountFactoryAbi,
  ChunksHeldError,
  planChunks,
  planIncrease,
  predictAccount,
  type AccountHolder,
  type Holder,
  type MarketSnapshot,
  type SessionCalendar,
  type UserPosition,
} from "@skate/sdk";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { CHUNKS_PAUSED } from "../../lib/hours";
import { increaseOptions, isCurrentHolder } from "../../lib/skate";
import { buildAdd, chunkAsPlan, chunksHeldText, frozenNoticeSays, maySend, readsTrimState, type AddOrder } from "./useTrade";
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
const NO_CALENDAR: SessionCalendar = { closures: [], calendarEnd: null };
const reads = (snap: MarketSnapshot, position: UserPosition = EMPTY, calendar: SessionCalendar = NO_CALENDAR) => ({
  snapshot: async () => snap,
  position: async () => position,
  calendar: async () => calendar,
  quoter,
});

/** What the preview showed for `o`: the same planner on the snapshot the user saw, as useTrade runs it. */
async function shownFor(o: AddOrder, snap: MarketSnapshot, position: UserPosition = EMPTY, calendar?: SessionCalendar): Promise<AddOrder["shown"]> {
  const p = {
    snap,
    position,
    addLoan: o.amountRaw,
    targetLeverage: o.lev,
    slippageBps: o.slip,
    ...increaseOptions(snap),
    tradeFeeBps: snap.tradeFeeBps,
    quoter,
    calendar,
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

describe("a stock market's chunk order lasts through the closure ahead (2026-10-29 final F-05)", () => {
  const utc = (y: number, m: number, day: number, h = 0) => Date.UTC(y, m - 1, day, h) / 1000;
  // Good Friday 2027 as the factory holds it (NyseCalendar.holiday): Friday 00:00 to Saturday 02:00 UTC, then the weekend.
  const calendar: SessionCalendar = { closures: [{ from: utc(2027, 3, 26), until: utc(2027, 3, 27, 2) }], calendarEnd: utc(2027, 12, 25, 2) };
  const reopens = utc(2027, 3, 29, 2);
  const placed = utc(2027, 3, 26, 1); // Thursday 21:00 in New York: the closure has begun
  const stock = (t: number) =>
    snapAt(10, { timestamp: BigInt(t), priceUpdatedAt: t, guard: { ...snapAt(10).guard!, session: true, pauseProbe: false, minChunk: 100n * USDG } });
  const chunked = order({ chunked: true, amountRaw: 400_000n * USDG });
  const restOf = (data: Hex) => {
    const { functionName, args } = decodeFunctionData({ abi: accountAbi, data });
    if (functionName !== "openChunked") throw new Error(functionName);
    return args[1] as { chunks: number; deadline: number };
  };

  it("sends it with a deadline that leaves its fills open session after the reopen, from the factory's calendar", async () => {
    const snap = stock(placed);
    const shown = await shownFor(chunked, snap, EMPTY, calendar);
    const { tx } = await buildAdd({ ...chunked, shown }, reads(snap, EMPTY, calendar));
    const rest = restOf(tx.data);
    // 3 days from placement would end Sunday 01:00 UTC, inside the closure, with only the first chunk filled.
    expect(Number(rest.deadline)).toBeGreaterThan(reopens + rest.chunks * 60);
    expect(Number(rest.deadline)).toBeLessThanOrEqual(placed + 7 * 86_400);
  });

  it("holds the chunks with a short reason when the calendar can't be read or the closure is too long", async () => {
    const snap = stock(placed);
    const shown = await shownFor(chunked, snap, EMPTY, calendar);
    const unread = { ...reads(snap), calendar: async () => Promise.reject(new Error("HTTP request failed")) };
    await expect(buildAdd({ ...chunked, shown }, unread)).rejects.toThrow();
    const long: SessionCalendar = { ...calendar, closures: [{ from: placed - 3_600, until: placed + 8 * 86_400 }] };
    await expect(buildAdd({ ...chunked, shown }, reads(snap, EMPTY, long))).rejects.toThrow(new ChunksHeldError("closure").message);
  });

  it("says why chunks aren't offered, in the SDK's words, once there's a reason to show", () => {
    expect(chunksHeldText(null, new ChunksHeldError("closure"))).toBe("The market is closed too long for chunks to finish. Try after it opens.");
    expect(chunksHeldText(null, new ChunksHeldError("unread"))).toBe("Couldn't read this market's hours. Try again.");
    expect(chunksHeldText("calendar", null)).toBe(CHUNKS_PAUSED);
    expect(chunksHeldText("guard", null)).toBe("Couldn't read this market's hours. Try again.");
    // A calendar read that failed says so, not that the calendar ran out (2026-10-29 final R-5).
    expect(chunksHeldText("failed", null)).toBe("Couldn't read this market's hours. Try again.");
    // The calendar still loading, or a plan error that isn't a hold: nothing to say.
    expect(chunksHeldText("unread", null)).toBeNull();
    expect(chunksHeldText(null, new Error("Nothing to buy"))).toBeNull();
  });
});

describe("one notice for a price the account won't add on (2026-10-29 final N-4)", () => {
  const stale = { lead: "x", stale: true };
  it("leaves it to the frozen-price notice for every answer of the open check but ok", () => {
    for (const openCheck of ["stale", "paused", "pool", "refused", "unknown"] as const) {
      expect(frozenNoticeSays(stale, { priceStale: false, openCheck }), openCheck).toBe(true);
    }
    expect(frozenNoticeSays(stale, { priceStale: true, openCheck: null })).toBe(true);
  });

  it("shows the plan's own problem otherwise", () => {
    expect(frozenNoticeSays(stale, { priceStale: false, openCheck: "ok" })).toBe(false);
    expect(frozenNoticeSays(stale, { priceStale: false, openCheck: null })).toBe(false);
    expect(frozenNoticeSays({ lead: "x" }, { priceStale: true, openCheck: "pool" })).toBe(false);
  });
});

describe("a chunk order holds its preview to the loan token's own decimals, as one trade does (2026-10-29 final D-07)", () => {
  // The same market with an 18-decimal loan token: every borrow in this world is far under one whole token there.
  const loan18 = { ...nvda, loan: { ...nvda.loan, decimals: 18 } };
  const snap18 = snapAt(10, { market: loan18 });
  // 40 NVDA the preview didn't have: the fresh plan borrows a few percent more, still under one whole token.
  const more = { collateral: 40n * E18, debt: 0n, borrowShares: 0n };

  it("lets a borrow under one whole 18-decimal token move like the single trade lets it", async () => {
    // One trade of this size, and a chunk order (only a large one is cut into chunks).
    for (const [chunked, amountRaw] of [[false, 3_000n * USDG], [true, 400_000n * USDG]] as const) {
      const o = order({ market: loan18, chunked, amountRaw });
      const shown = await shownFor(o, snap18);
      await expect(buildAdd({ ...o, shown }, reads(snap18, more))).resolves.toBeDefined();
    }
  });
});

describe("the account's own trims switch is read when the trims are unknown (2026-10-29 final F-03)", () => {
  it("reads it when the snapshot's trims are known or couldn't be read, and not when the market has none", () => {
    expect(readsTrimState(snapAt(10, { trims: { preLltv: 7n * 10n ** 17n } as never }))).toBe(true);
    expect(readsTrimState(snapAt(10, { trims: null, trimsUnknown: true }))).toBe(true);
    expect(readsTrimState(snapAt(10))).toBe(false);
    expect(readsTrimState(undefined)).toBe(false);
  });
});
