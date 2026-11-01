/**
 * Sizing a keeper fill across a fee change (2026-10-29 final D-02, round 3), and the per-chunk rounding slack
 * checkOrderFits allows (D-08). A fill's route settles exactly what the planner says the account sends. A v11 account
 * floors the buy on the loan token put in less the fee at the order's cap, and holds what the route kept to no less
 * than that: sized on the order's own fee, the route swaps exactly that, so loan token parked in the router can't move
 * the floor or the premium ceiling, and whatever the account sends past it (a lower fee in force) comes back to the
 * owner. Before v11 the account floors the buy on all it sent: a fill sizes on the fee in force, capped at the order's,
 * and waits while a rise is due (2026-10-29 final review, N-3).
 */
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { fillHeldForFeeRise, nextChunkSwapIn, planChunks } from "../src/chunks";
import { poolKeyFor, type SkateMarket } from "../src/deployments";
import { collateralValue, ORACLE_PRICE_SCALE, WAD } from "../src/math";
import { tradeFee } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";

const T = 1_790_000_000;
const USDG = 10n ** 6n;

describe("a keeper fill across a fee change", () => {
  const o = { loanLeft: 0n, borrowLeft: 1_000n * USDG, chunksLeft: 1, feeBps: 30, version: 11 };
  const swapIn = (bps: number) => 1_000n * USDG - tradeFee(1_000n * USDG, bps, true);
  const due = { tradeFeeBps: 10, nextFeeBps: 20, nextFeeFrom: T + 200 };

  it("sizes a v11 fill on the order's own fee, whatever the fee in force (round 3)", () => {
    // After a cut to 10 bps: the route swaps what the account floors on, and the 20 bps it doesn't take come back.
    expect(nextChunkSwapIn(o, 10)).toBe(swapIn(30));
    expect(nextChunkSwapIn(o, { tradeFeeBps: 10, nextFeeBps: 0, nextFeeFrom: 0 }, T + 300)).toBe(swapIn(30));
    // A rise due by the deadline, up to the cap or past it: still the order's fee, which the fill never pays more than.
    expect(nextChunkSwapIn(o, due, T + 300)).toBe(swapIn(30));
    expect(nextChunkSwapIn(o, { tradeFeeBps: 10, nextFeeBps: 50, nextFeeFrom: T + 200 }, T + 300)).toBe(swapIn(30));
    expect(nextChunkSwapIn(o, { tradeFeeBps: 50, nextFeeBps: 0, nextFeeFrom: 0 }, T + 300)).toBe(swapIn(30));
    // A schedule that couldn't be read doesn't matter either, and none ever holds it.
    expect(nextChunkSwapIn(o, { tradeFeeBps: 10, nextFeeBps: null, nextFeeFrom: null }, T + 300)).toBe(swapIn(30));
    expect(fillHeldForFeeRise(o, due, T + 300)).toBe(false);
    // The account caps a buy's fee at the factory's most (MAX_FEE_BPS), and so does the fill.
    expect(nextChunkSwapIn({ ...o, feeBps: 250 }, 10)).toBe(swapIn(100));
  });

  it("sizes on the fee in force, capped at the order's, before v11 (and on a v11 order without a fee)", () => {
    for (const version of [10, undefined]) {
      const v10 = { ...o, version };
      expect(nextChunkSwapIn(v10, 10)).toBe(swapIn(10));
      expect(nextChunkSwapIn(v10, 50)).toBe(swapIn(30));
      expect(nextChunkSwapIn(v10, { tradeFeeBps: 10, nextFeeBps: 20, nextFeeFrom: T + 1_000 }, T + 300)).toBe(swapIn(10));
      expect(nextChunkSwapIn(v10, { tradeFeeBps: 10, nextFeeBps: null, nextFeeFrom: null }, T + 300)).toBe(swapIn(10));
    }
    const { feeBps: _, ...feeless } = o;
    expect(nextChunkSwapIn(feeless, 10)).toBe(swapIn(10));
  });

  it("holds a fill before v11 while a rise it would pay is due by its deadline, and never sizes on the rise (N-3)", () => {
    // v10 floors a buy on everything the account sent: sized on the rise and landing first, the surplus swept back
    // would leave the floor short by the fee's difference.
    for (const version of [10, undefined]) {
      const v10 = { ...o, version };
      expect(nextChunkSwapIn(v10, due, T + 300)).toBe(swapIn(10));
      expect(fillHeldForFeeRise(v10, due, T + 300)).toBe(true);
    }
    const v10 = { ...o, version: 10 };
    // Not due by the deadline, none scheduled, unread, already in force, or past what the order pays anyway: no hold.
    expect(fillHeldForFeeRise(v10, { ...due, nextFeeFrom: T + 1_000 }, T + 300)).toBe(false);
    expect(fillHeldForFeeRise(v10, { tradeFeeBps: 10, nextFeeBps: 0, nextFeeFrom: 0 }, T + 300)).toBe(false);
    expect(fillHeldForFeeRise(v10, { tradeFeeBps: 10, nextFeeBps: null, nextFeeFrom: null }, T + 300)).toBe(false);
    expect(fillHeldForFeeRise(v10, { tradeFeeBps: 20, nextFeeBps: 20, nextFeeFrom: T - 60 }, T + 300)).toBe(false);
    expect(fillHeldForFeeRise({ ...v10, feeBps: 10 }, due, T + 300)).toBe(false);
  });
});

/** SkateAccountFactory.checkOrderFits, with the first chunk filled at its expected price. */
function orderFits(p: { debt: bigint; value: bigint; borrow: bigint; spend: bigint; chunks: number; tol: number; feeBps: number; price: bigint; line: bigint }): boolean {
  const slack = BigInt(p.chunks) * ((2n * p.price) / ORACLE_PRICE_SCALE + 3n);
  let bought = ((p.spend - tradeFee(p.spend, p.feeBps, true)) * BigInt(10_000 - p.tol)) / 10_000n;
  bought = bought > slack ? bought - slack : 0n;
  return !(p.debt * WAD > p.value * p.line || (p.debt + p.borrow) * WAD > (p.value + bought) * p.line);
}

describe("an order's worst case allows the factory's rounding slack", () => {
  // A whole-unit collateral at $300: two units of it, the slack the factory allows each chunk, are worth $600, which a
  // 4x order near its LTV ceiling has no room for.
  const TOKEN = getAddress("0x0100000000000000000000000000000000000001");
  const LOAN = getAddress("0x5000000000000000000000000000000000000005");
  const ZERO = getAddress("0x0000000000000000000000000000000000000000");
  const market: SkateMarket = {
    symbol: "WHOLE",
    id: `0x${"33".repeat(32)}`,
    params: { loanToken: LOAN, collateralToken: TOKEN, oracle: ZERO, irm: ZERO, lltv: 770_000_000_000_000_000n },
    collateral: { address: TOKEN, symbol: "WHOLE", decimals: 0, feed: ZERO },
    loan: { address: LOAN, symbol: "USDG", decimals: 6, feed: ZERO },
    pool: poolKeyFor(TOKEN, LOAN, 500, 10, ZERO),
    vault: false,
  };
  const P = usdToOraclePrice(market, 300);
  const snap = {
    market,
    timestamp: BigInt(T),
    state: { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: BigInt(T), fee: 0n },
    oraclePrice: P,
    swapFeeBps: 5,
    priceUpdatedAt: T,
    priceStale: false,
    openCheck: "ok",
    tradeFeeBps: 10,
    accountVersion: 10,
    guard: { maxAge: [86_400, 0, 0, 0], maxPremiumBps: 300, minChunk: 100n * USDG, poolId: `0x${"00".repeat(32)}` },
    trims: null,
    trimsUnknown: false,
  } as unknown as MarketSnapshot;
  const quoter: Quoter = {
    quote: async (_p, tokenIn, amountIn) => (tokenIn === LOAN ? (amountIn * ORACLE_PRICE_SCALE * 9_990n) / P / 10_000n : (amountIn * P * 9_990n) / ORACLE_PRICE_SCALE / 10_000n),
    quoteIn: async () => 0n,
  };

  it("plans only orders the factory places", async () => {
    const plan = await planChunks({ snap, position: { collateral: 0n, debt: 0n, borrowShares: 0n }, addLoan: 10_000n * USDG, targetLeverage: 4, quoter, tradeFeeBps: 10 }).catch(
      (e: unknown) => e,
    );
    if (plan instanceof Error) return; // Refusing is fine: placing an order the factory refuses isn't.
    expect(plan).not.toBeNull();
    const c = plan as NonNullable<Awaited<ReturnType<typeof planChunks>>>;
    const firstOut = await quoter.quote(market.pool, LOAN, c.first.routeIn!);
    expect(
      orderFits({
        debt: c.first.borrowAssets,
        value: collateralValue(firstOut, P),
        borrow: c.rest.borrowAssets,
        spend: c.rest.depositLoan + c.rest.borrowAssets,
        chunks: c.rest.chunks,
        tol: c.rest.maxOracleDeviationBps,
        feeBps: 10,
        price: P,
        line: c.rest.maxLtv,
      }),
    ).toBe(true);
  });
});
