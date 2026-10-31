/**
 * Chunk orders on stock markets and the session they fill in (2026-10-29 final F-05). The factory refuses keeper fills
 * on a session market from Saturday 00:00 to Monday 02:00 UTC, in each holiday closure, and once its calendar runs out;
 * a long weekend or Christmas closes it for 74 to 80 hours. An order that lived a flat 72 hours could expire inside
 * that stretch with only its first chunk filled. On a session market the order now lives past the next reopen plus the
 * time its chunks take, within the factory's 7 days and its calendar, and the planner refuses when that can't fit.
 */
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import * as sdk from "../src/index";
import { CHUNK_ORDER_LIFETIME_S } from "../src/chunks";
import { getDeployment, poolKeyFor, type SkateMarket } from "../src/deployments";
import { ORACLE_PRICE_SCALE } from "../src/math";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";
import { stubClient } from "./stubClient";

const DAY = 86_400;
const HOUR = 3_600;
const utc = (y: number, m: number, d: number, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min) / 1000;

/** NyseCalendar.sol's closures around Christmas 2026 and New Year's Day 2027. */
const holiday = (y: number, m: number, d: number) => {
  const day = utc(y, m, d);
  const monday = new Date(day * 1000).getUTCDay() === 1;
  return { from: monday ? day - 2 * DAY : day, until: day + DAY + 2 * HOUR };
};
const earlyClose = (y: number, m: number, d: number) => ({ from: utc(y, m, d, m >= 4 && m <= 10 ? 17 : 18), until: utc(y, m, d) + DAY + 2 * HOUR });
const closures = [earlyClose(2026, 12, 24), holiday(2026, 12, 25), holiday(2027, 1, 1), holiday(2027, 1, 18)];
const calendar = { closures, calendarEnd: utc(2027, 12, 25) };

describe("the factory's session, as the SDK reads it", () => {
  it("closes from Saturday 00:00 to Monday 02:00 UTC, in each closure, and from the calendar's end", () => {
    const closed = (t: number, cal: sdk.SessionCalendar = calendar) => sdk.sessionClosedAt(t, cal);
    expect(closed(utc(2026, 11, 6, 23, 59))).toBe(false); // Friday
    expect(closed(utc(2026, 11, 7))).toBe(true); // Saturday 00:00
    expect(closed(utc(2026, 11, 9, 1, 59))).toBe(true);
    expect(closed(utc(2026, 11, 9, 2))).toBe(false); // Monday 02:00
    expect(closed(utc(2026, 12, 24, 17, 59))).toBe(false);
    expect(closed(utc(2026, 12, 24, 18))).toBe(true); // the 13:00 close
    expect(closed(utc(2026, 12, 31, 12))).toBe(false);
    expect(closed(utc(2027, 1, 1, 12))).toBe(true);
    expect(closed(utc(2027, 1, 2, 2) - 1)).toBe(true);
    expect(closed(utc(2026, 12, 2), { closures: [], calendarEnd: utc(2026, 12, 2) })).toBe(true);
    expect(closed(utc(2026, 12, 2), { closures: [], calendarEnd: null })).toBe(false);
  });

  it("finds the next open across a holiday and the weekend after it", () => {
    expect(sdk.nextSessionOpen(utc(2026, 12, 24, 18, 30), calendar)).toBe(utc(2026, 12, 28, 2));
    expect(sdk.nextSessionOpen(utc(2026, 12, 23, 12), calendar)).toBe(utc(2026, 12, 23, 12));
    expect(sdk.nextSessionOpen(utc(2026, 12, 24, 18, 30), { closures, calendarEnd: utc(2026, 12, 26) })).toBeNull();
  });

  it("reads the current factory's closures and where they run out", async () => {
    const real = getDeployment(46630);
    const { client } = stubClient({ closures: [{ from: 10, until: 20 }], calendarEnd: 99n });
    expect(await sdk.readSessionCalendar(client, real)).toEqual({ closures: [{ from: 10, until: 20 }], calendarEnd: 99 });
    // A v9 factory has closures but no calendar end; a deployment without accounts has neither.
    const v9 = { accounts: { ...real.accounts!, version: 9 } };
    expect(await sdk.readSessionCalendar(client, v9)).toEqual({ closures: [{ from: 10, until: 20 }], calendarEnd: null });
    expect(await sdk.readSessionCalendar(client, { accounts: null })).toEqual({ closures: [], calendarEnd: null });
    // A failed read throws: the chunks hold until it has been read.
    await expect(sdk.readSessionCalendar(stubClient().client, real)).rejects.toThrow();
  });

  it("counts open time only", () => {
    // Thursday 17:00 UTC on Christmas Eve: an hour open, then closed until Monday 02:00.
    expect(sdk.sessionTimeReached(utc(2026, 12, 24, 17), 2 * HOUR, calendar, Infinity)).toBe(utc(2026, 12, 28, 3));
    expect(sdk.sessionTimeReached(utc(2026, 12, 24, 17), 2 * HOUR, calendar, utc(2026, 12, 28))).toBeNull();
  });
});

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770_000_000_000_000_000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const P = usdToOraclePrice(market, 180);
const snapAt = (t: number, session = true) =>
  ({
    market,
    timestamp: BigInt(t),
    state: { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: BigInt(t), fee: 0n },
    oraclePrice: P,
    swapFeeBps: 5,
    priceUpdatedAt: t,
    priceStale: false,
    openCheck: "ok",
    tradeFeeBps: 10,
    accountVersion: 10,
    guard: { maxAge: [360_000, 0, 0, 0], maxPremiumBps: 300, minChunk: 10n * 10n ** 6n, poolId: `0x${"00".repeat(32)}`, session, pauseProbe: false },
    trims: null,
    trimsUnknown: false,
  }) as unknown as MarketSnapshot;
const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) => {
    const impact = 10_000n - 5n - amountIn / (tokenIn === USDG ? 10n ** 9n : 10n ** 19n);
    return tokenIn === USDG ? (amountIn * ORACLE_PRICE_SCALE * impact) / P / 10_000n : (amountIn * P * impact) / ORACLE_PRICE_SCALE / 10_000n;
  },
  quoteIn: async () => {
    throw new Error("not used");
  },
};
const EMPTY = { collateral: 0n, debt: 0n, borrowShares: 0n };
const order = (t: number, over: Record<string, unknown> = {}) =>
  sdk.planChunks({ snap: snapAt(t), position: EMPTY, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter, tradeFeeBps: 10, calendar, ...over } as never);

describe("a stock market's chunk order lives through the closure it's placed in", () => {
  it("runs past Monday's reopen plus its chunks when placed on Christmas Eve", async () => {
    const now = utc(2026, 12, 24, 18, 30);
    const plan = (await order(now))!;
    const reopen = utc(2026, 12, 28, 2);
    const deadline = Number(plan.rest.deadline);
    expect(deadline).toBeGreaterThanOrEqual(reopen + plan.rest.chunks * 60);
    expect(deadline).toBeLessThanOrEqual(now + 7 * DAY);
  });

  it("keeps the usual lifetime when the session has room", async () => {
    const now = utc(2026, 12, 2, 12);
    expect(Number((await order(now))!.rest.deadline)).toBe(now + CHUNK_ORDER_LIFETIME_S);
  });

  it("holds the order when the chunks can't fill before the factory stops them", async () => {
    const now = utc(2026, 12, 24, 18, 30);
    // The calendar runs out before Monday's reopen: no fill could land.
    const ranOut = await order(now, { calendar: { closures, calendarEnd: utc(2026, 12, 27) } }).catch((e: unknown) => e);
    expect(ranOut).toBeInstanceOf(sdk.ChunksHeldError);
    expect((ranOut as InstanceType<typeof sdk.ChunksHeldError>).reason).toBe("calendar");
    // Closures that keep the market shut past the order's 7 days.
    const shut = [{ from: now - HOUR, until: now + 4 * DAY }, { from: now + 4 * DAY, until: now + 8 * DAY }];
    const long = await order(now, { calendar: { closures: shut, calendarEnd: now + 300 * DAY } }).catch((e: unknown) => e);
    expect(long).toBeInstanceOf(sdk.ChunksHeldError);
    expect((long as InstanceType<typeof sdk.ChunksHeldError>).reason).toBe("closure");
    expect((long as Error).message).toBe("The market is closed too long for chunks to finish. Try after it opens.");
  });

  it("holds the order on a stock market until the calendar has been read", async () => {
    const err = await order(utc(2026, 12, 2, 12), { calendar: undefined }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(sdk.ChunksHeldError);
    expect((err as InstanceType<typeof sdk.ChunksHeldError>).reason).toBe("unread");
  });

  it("holds the order when the market's guard couldn't be read", async () => {
    const snap = { ...snapAt(utc(2026, 12, 2, 12)), guard: null, guardUnknown: true } as unknown as MarketSnapshot;
    const err = await sdk.planChunks({ snap, position: EMPTY, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter, tradeFeeBps: 10 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(sdk.ChunksHeldError);
  });

  it("leaves a market without exchange hours alone", async () => {
    const now = utc(2026, 12, 24, 18, 30);
    const plan = (await sdk.planChunks({ snap: snapAt(now, false), position: EMPTY, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter, tradeFeeBps: 10 }))!;
    expect(Number(plan.rest.deadline)).toBe(now + CHUNK_ORDER_LIFETIME_S);
  });
});
