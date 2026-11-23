/**
 * Account v12 moves a whole position between two markets with the same collateral and loan token (migrateMarket):
 * planMoveMarket sizes the pay-down, added collateral or sale that lands it under the target LTV on `to`, and
 * suggestMove says when to nudge.
 */
import { getAddress, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { poolKeyFor, type SkateMarket } from "../src/deployments";
import { collateralValue, ORACLE_PRICE_SCALE, WAD } from "../src/math";
import {
  MOVE_LTV_HEADROOM,
  moveCeiling,
  moveLine,
  movePayDown,
  planMoveMarket,
  suggestMove,
  type MovePlanInput,
} from "../src/movePlan";
import { OPEN_LTV_MARGIN, tradeFee, TRIM_LINE_MARGIN } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { AnyMarketSnapshot, MarketSnapshot, UnpricedMarketSnapshot, UserPosition } from "../src/reads";
import { PriceDeviationError, type Quoter } from "../src/swap";

const USDG = getAddress("0x1000000000000000000000000000000000000001");
const NVDA = getAddress("0x2000000000000000000000000000000000000002");
const TSLA = getAddress("0x3000000000000000000000000000000000000003");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const E18 = 10n ** 18n;
const usd = (x: number) => BigInt(Math.round(x * 1e6));
const pct = (x: number) => BigInt(Math.round(x * 1e4)) * 10n ** 12n;

function nvdaMarket(key: string, lltv: bigint, id: string, curator?: string): SkateMarket {
  return {
    symbol: "NVDA",
    key,
    ...(curator && { curator }),
    id: `0x${id.repeat(32)}` as Hex,
    params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv },
    collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
    loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
    pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
    vault: false,
  };
}
const galaxy = nvdaMarket("NVDA-galaxy", pct(62.5), "aa", "Galaxy");
const thesis = nvdaMarket("NVDA-thesis", pct(38.5), "bb", "Thesis");
const base = nvdaMarket("NVDA", pct(77), "cc");
const PRICE = usdToOraclePrice(galaxy, 180);

function snap(market: SkateMarket, o: Partial<MarketSnapshot> = {}): MarketSnapshot {
  return {
    market,
    timestamp: 1_790_400_000n,
    state: { totalSupplyAssets: usd(1e6), totalSupplyShares: usd(1e6) * 10n ** 6n, totalBorrowAssets: usd(5e5), totalBorrowShares: usd(5e5) * 10n ** 6n, lastUpdate: 1_790_400_000n, fee: 0n },
    borrowRatePerSecond: 0n,
    borrowApy: 0.08,
    supplyApy: 0.04,
    utilization: 0.5,
    liquidity: usd(5e5),
    openCheck: "ok",
    guard: null,
    swapFeeBps: 5,
    swapFeePips: 500,
    tradeFeeBps: 10,
    accountVersion: 12,
    trims: null,
    oraclePrice: PRICE,
    priceUsd: 180,
    priceUpdatedAt: 1_790_400_000,
    priceStale: false,
    poolPrice: PRICE,
    poolDeviationBps: 0,
    ...o,
  } as MarketSnapshot;
}

/** Fills at `keepBps` of the oracle value, both ways; counts its quotes. */
function quoterAt(keepBps: bigint, price = PRICE) {
  const calls = { quote: 0, quoteIn: 0 };
  const q: Quoter = {
    quote: async (_p, tokenIn: Address, amountIn) => {
      calls.quote++;
      return tokenIn === NVDA ? (((amountIn * price) / ORACLE_PRICE_SCALE) * keepBps) / 10_000n : (((amountIn * ORACLE_PRICE_SCALE) / price) * keepBps) / 10_000n;
    },
    quoteIn: async (_p, tokenIn: Address, amountOut) => {
      calls.quoteIn++;
      return tokenIn === NVDA ? ((amountOut * ORACLE_PRICE_SCALE * 10_000n) / (price * keepBps)) + 1n : ((amountOut * price * 10_000n) / (ORACLE_PRICE_SCALE * keepBps)) + 1n;
    },
  };
  return { q, calls };
}

// 10 NVDA at $180 ($1,800) owing $1,000: 55.6% LTV, fine on Galaxy's 62.5%, too high for Thesis's 38.5%.
const position: UserPosition = { collateral: 10n * E18, borrowShares: usd(1000) * 10n ** 6n, debt: usd(1000) };
const Dbuf = (usd(1000) * 10_005n + 9_999n) / 10_000n;
const input = (o: Partial<MovePlanInput> = {}): MovePlanInput => ({
  from: snap(galaxy),
  to: snap(thesis),
  position,
  source: "account",
  ...o,
});
const ltvAfter = (debt: bigint, collateral: bigint) => Number((debt * WAD) / collateralValue(collateral, PRICE)) / 1e18;

describe("the line and the default target", () => {
  it("is the LLTV without trims, and 0.5 points under where trims start with them", () => {
    expect(moveLine(snap(thesis))).toBe(pct(38.5));
    expect(moveCeiling(snap(thesis))).toBe(pct(38.5) - MOVE_LTV_HEADROOM);
    const trims = { address: ZERO, preLltv: pct(58), preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
    expect(moveLine(snap(galaxy, { trims }))).toBe(pct(58) - TRIM_LINE_MARGIN);
  });
});

describe("planMoveMarket", () => {
  it("moves as it is when the position already sits under the target's ceiling", async () => {
    const small = { ...position, debt: usd(500), borrowShares: usd(500) * 10n ** 6n };
    const plan = await planMoveMarket(input({ from: snap(base), to: snap(galaxy), position: small }));
    expect(plan.fit).toBe("none");
    expect(plan.args).toMatchObject({ pullLoan: 0n, pullCollateral: 0n, sell: 0n, minLoanOut: 0n, maxFeeBps: 0, maxOracleDeviationBps: 0 });
    // The account's own position moves free, and keeps its LTV (~27.8%).
    expect(plan.fees).toEqual({ walletFee: 0n, saleFee: 0n, saleFeeCollateral: 0n, total: 0n });
    expect(plan.after.metrics!.ltv).toBeCloseTo(500 / 1800, 6);
    expect(plan.targetLtv).toBeLessThan(moveCeiling(snap(galaxy)));
    // Its ceiling: the worst landing (the debt with its interest buffer) plus a point.
    expect(plan.args.maxLtv).toBeGreaterThan(plan.targetLtv);
    expect(plan.args.maxLtv).toBeLessThanOrEqual(plan.targetLtv + OPEN_LTV_MARGIN + 10n ** 12n);
    expect(plan.before.borrowApy).toBe(0.08);
    expect(plan.blocked).toBeNull();
    expect(plan.approvals).toEqual([]);
  });

  it("pays the debt down from the wallet to land on the target's ceiling", async () => {
    const plan = await planMoveMarket(input({ fit: "walletLoan" }));
    const t = pct(33.5);
    expect(plan.targetLtv).toBe(t);
    expect(plan.fit).toBe("walletLoan");
    const allowed = (collateralValue(10n * E18, PRICE) * t) / WAD;
    expect(plan.args.pullLoan).toBe(Dbuf - allowed);
    expect(plan.approvals).toEqual([{ token: USDG, amount: plan.args.pullLoan }]);
    // Worst case (the buffered debt) lands exactly on it; the ceiling sent is a point over, under the LLTV.
    expect((Dbuf - plan.args.pullLoan) * WAD <= collateralValue(10n * E18, PRICE) * t).toBe(true);
    expect(plan.args.maxLtv).toBeLessThanOrEqual(t + OPEN_LTV_MARGIN + 1n);
    expect(plan.args.maxLtv).toBeLessThan(thesis.params.lltv);
    expect(plan.after.debt).toBe(usd(1000) - plan.args.pullLoan);
    expect(plan.borrows).toBe(plan.after.debt);
  });

  it("adds the wallet's collateral instead", async () => {
    const plan = await planMoveMarket(input({ fit: "walletCollateral" }));
    expect(plan.fit).toBe("walletCollateral");
    const c = 10n * E18 + plan.args.pullCollateral;
    expect(Dbuf * WAD <= collateralValue(c, PRICE) * plan.targetLtv).toBe(true);
    // The least that does it.
    expect(Dbuf * WAD <= collateralValue(c - 10n ** 12n, PRICE) * plan.targetLtv).toBe(false);
    expect(plan.approvals).toEqual([{ token: NVDA, amount: plan.args.pullCollateral }]);
    expect(plan.after.collateral).toBe(c);
  });

  it("sells as little as lands it under the target, the fee on the oracle value and the proceeds at their minimum", async () => {
    const { q, calls } = quoterAt(9_950n);
    const plan = await planMoveMarket(input({ fit: "sell", quoter: q }));
    expect(plan.fit).toBe("sell");
    const s = plan.sale!;
    expect(s.sold).toBe(plan.args.sell);
    expect(s.routeIn).toBe(s.sold);
    const fair = collateralValue(s.sold, PRICE);
    expect(s.fair).toBe(fair);
    // Worst case: proceeds at minLoanOut, less the fee on the larger of them and the oracle value (rounded up).
    const worst = (S: bigint, minOut: bigint) => {
      const net = minOut - tradeFee(minOut > collateralValue(S, PRICE) ? minOut : collateralValue(S, PRICE), 10, true);
      return (Dbuf - net) * WAD <= collateralValue(10n * E18 - S, PRICE) * plan.targetLtv;
    };
    expect(worst(s.sold, plan.args.minLoanOut)).toBe(true);
    // A tenth of a percent less doesn't land.
    const less = s.sold - s.sold / 1_000n;
    const lessOut = ((collateralValue(less, PRICE) * 9_950n) / 10_000n * 9_970n) / 10_000n;
    expect(worst(less, lessOut)).toBe(false);
    // minLoanOut: the quote less 30 bps slippage, never under the oracle limit (150 + 30 bps).
    expect(plan.args.minLoanOut).toBe((s.expectedOut * 9_970n) / 10_000n);
    expect(plan.args.maxOracleDeviationBps).toBe(180);
    expect(plan.args.minPriceX36).toBe((PRICE * 9_820n) / 10_000n);
    expect(plan.args.maxFeeBps).toBe(10);
    expect(plan.fees.saleFee).toBe(tradeFee(fair, 10, true));
    expect(plan.after.collateral).toBe(10n * E18 - s.sold);
    expect(plan.after.metrics!.ltv).toBeLessThanOrEqual(0.335);
    expect(plan.after.metrics!.ltv).toBeGreaterThan(0.33);
    expect(plan.approvals).toEqual([]);
    expect(calls.quote).toBeLessThanOrEqual(6);
  });

  it("refuses a sale whose quote sits too far under the oracle", async () => {
    await expect(planMoveMarket(input({ fit: "sell", quoter: quoterAt(9_700n).q }))).rejects.toBeInstanceOf(PriceDeviationError);
  });

  it("picks the wallet's loan token, then its collateral, then a sale on auto", async () => {
    const { q } = quoterAt(9_950n);
    const rich = await planMoveMarket(input({ quoter: q, wallet: { loan: usd(1000), collateral: 0n } }));
    expect(rich.fit).toBe("walletLoan");
    const nvdaOnly = await planMoveMarket(input({ quoter: q, wallet: { loan: usd(10), collateral: 100n * E18 } }));
    expect(nvdaOnly.fit).toBe("walletCollateral");
    const empty = await planMoveMarket(input({ quoter: q, wallet: { loan: 0n, collateral: 0n } }));
    expect(empty.fit).toBe("sell");
    // Without balances it sells.
    expect((await planMoveMarket(input({ quoter: q }))).fit).toBe("sell");
  });

  it("says when the wallet hasn't what the chosen fit pulls", async () => {
    const plan = await planMoveMarket(input({ fit: "walletLoan", wallet: { loan: usd(10), collateral: 0n } }));
    expect(plan.blocked).toBe("wallet");
  });

  it("pays the one-time fee in collateral on a position from the wallet", async () => {
    const small = { ...position, debt: usd(500), borrowShares: usd(500) * 10n ** 6n };
    const plan = await planMoveMarket(input({ from: snap(base), to: snap(galaxy), position: small, source: "wallet" }));
    const fee = tradeFee(10n * E18, 10, true);
    expect(plan.fees.walletFee).toBe(fee);
    expect(plan.fees.total).toBe(collateralValue(fee, PRICE));
    expect(plan.after.collateral).toBe(10n * E18 - fee);
    expect(plan.args.maxFeeBps).toBe(10);
    // From an older skate9 account it's free.
    expect((await planMoveMarket(input({ from: snap(base), to: snap(galaxy), position: small, source: "previous" }))).fees.walletFee).toBe(0n);
  });

  it("aims at a lower target the owner chooses, and refuses one past the line", async () => {
    const plan = await planMoveMarket(input({ fit: "walletLoan", targetLtv: pct(20) }));
    expect(plan.targetLtv).toBe(pct(20));
    expect(ltvAfter(Dbuf - plan.args.pullLoan, 10n * E18)).toBeLessThanOrEqual(0.2);
    await expect(planMoveMarket(input({ targetLtv: pct(39) }))).rejects.toThrow(/past this market's limit/);
  });

  it("aims under the trim line when the target has trims", async () => {
    const trims = { address: ZERO, preLltv: pct(35), preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
    const plan = await planMoveMarket(input({ to: snap(thesis, { trims }), fit: "walletLoan" }));
    expect(plan.targetLtv).toBe(pct(35) - TRIM_LINE_MARGIN - MOVE_LTV_HEADROOM);
    expect(plan.args.maxLtv).toBeLessThanOrEqual(pct(35) - TRIM_LINE_MARGIN);
    expect(plan.after.trimsAt).toBe(pct(35));
    await expect(planMoveMarket(input({ to: snap(thesis, { trimsUnknown: true }) }))).rejects.toThrow(/trims/);
  });

  it("flags a target that isn't listed, or can't lend what the move borrows there", async () => {
    expect((await planMoveMarket(input({ to: snap(thesis, { openCheck: "unlisted" }), fit: "walletLoan" }))).blocked).toBe("unlisted");
    expect((await planMoveMarket(input({ to: snap(thesis, { liquidity: usd(100) }), fit: "walletLoan" }))).blocked).toBe("liquidity");
  });

  it("moves a position with no debt as it is, without a flash loan's worth of anything", async () => {
    const plan = await planMoveMarket(input({ position: { collateral: 10n * E18, borrowShares: 0n, debt: 0n } }));
    expect(plan.fit).toBe("none");
    expect(plan.after.debt).toBe(0n);
    expect(plan.args.maxLtv).toBe(OPEN_LTV_MARGIN);
  });

  it("refuses markets that don't pair, and moving the account's position onto its own market", async () => {
    const tsla = { ...thesis, id: `0x${"dd".repeat(32)}` as Hex, params: { ...thesis.params, collateralToken: TSLA } };
    await expect(planMoveMarket(input({ to: snap(tsla) }))).rejects.toThrow(/same collateral/);
    await expect(planMoveMarket(input({ to: snap(galaxy) }))).rejects.toThrow(/already on this market/);
    // From the wallet into the same market is a plain move in.
    await expect(planMoveMarket(input({ to: snap(galaxy), source: "wallet" }))).resolves.toBeDefined();
  });

  it("clears the debt when the target has no price: a pay-down, or a sale with the fee in collateral", async () => {
    const unpriced = {
      ...snap(thesis),
      priceUnavailable: true,
      priceError: "oracleReverted",
      oraclePrice: null,
      priceUsd: null,
      poolDeviationBps: null,
    } as unknown as UnpricedMarketSnapshot;
    const pay = await planMoveMarket(input({ to: unpriced, fit: "walletLoan" }));
    expect(pay.targetLtv).toBe(0n);
    expect(pay.args.pullLoan).toBe(Dbuf);
    expect(pay.after.debt).toBe(0n);
    // Its before still reads at `from`'s price; the after has none.
    expect(pay.before.metrics).not.toBeNull();
    expect(pay.after.metrics).toBeNull();
    const sold = await planMoveMarket(input({ to: unpriced, fit: "sell", quoter: quoterAt(9_950n).q }));
    const s = sold.sale!;
    expect(sold.fees.saleFeeCollateral).toBe(tradeFee(s.sold, 10, true));
    expect(s.routeIn).toBe(s.sold - sold.fees.saleFeeCollateral);
    expect(s.minOut).toBeGreaterThanOrEqual(Dbuf);
    expect(sold.args.maxOracleDeviationBps).toBe(2_000);
    expect(sold.args.minPriceX36).toBe((s.minOut * ORACLE_PRICE_SCALE) / s.routeIn);
    await expect(planMoveMarket(input({ to: unpriced, fit: "walletCollateral" }))).rejects.toThrow(/can't clear the debt/);
  });
});

describe("planMoveMarket onto a position the account already holds on `to`", () => {
  const buf = (x: bigint) => (x * 10_005n + 9_999n) / 10_000n;
  // 5 NVDA ($900) owing $200 on Thesis already: merged with the move, 15 NVDA ($2,700) owing $1,200 (44%).
  const existing: UserPosition = { collateral: 5n * E18, borrowShares: usd(200) * 10n ** 6n, debt: usd(200) };
  const owed = Dbuf + buf(usd(200));

  it("sizes the pay-down on the merged position, and borrows only what the move needs", async () => {
    const plan = await planMoveMarket(input({ existing, fit: "walletLoan" }));
    expect(plan.targetLtv).toBe(pct(33.5));
    expect(plan.args.pullLoan).toBe(owed - (collateralValue(15n * E18, PRICE) * pct(33.5)) / WAD);
    expect((owed - plan.args.pullLoan) * WAD <= collateralValue(15n * E18, PRICE) * pct(33.5)).toBe(true);
    expect(plan.existing).toMatchObject({ collateral: 5n * E18, debt: usd(200) });
    expect(plan.existing!.metrics!.ltv).toBeCloseTo(200 / 900, 6);
    expect(plan.after.collateral).toBe(15n * E18);
    expect(plan.after.debt).toBe(usd(1200) - plan.args.pullLoan);
    expect(plan.borrows).toBe(usd(1000) - plan.args.pullLoan);
    expect(plan.after.metrics!.ltv).toBeLessThanOrEqual(0.335);
  });

  it("pays the existing debt down with what's pulled past the moved debt", async () => {
    const plan = await planMoveMarket(input({ existing, fit: "walletLoan", targetLtv: pct(2) }));
    expect(plan.args.pullLoan).toBeGreaterThan(usd(1000));
    expect(plan.borrows).toBe(0n);
    expect(plan.after.debt).toBe(usd(1200) - plan.args.pullLoan);
    expect(plan.after.metrics!.ltv).toBeLessThanOrEqual(0.02);
  });

  it("sells only moved collateral, landing the merged position under the target", async () => {
    const plan = await planMoveMarket(input({ existing, fit: "sell", quoter: quoterAt(9_950n).q }));
    const s = plan.sale!;
    expect(s.sold).toBeLessThan(10n * E18);
    const net = plan.args.minLoanOut - tradeFee(s.fair, 10, true);
    expect((owed - net) * WAD <= collateralValue(15n * E18 - s.sold, PRICE) * plan.targetLtv).toBe(true);
    expect(plan.after.collateral).toBe(15n * E18 - s.sold);
    // Less to sell than the merged debt would need from the move alone: the existing collateral carries some of it.
    const alone = await planMoveMarket(input({ fit: "sell", quoter: quoterAt(9_950n).q }));
    expect(s.sold).toBeLessThan(alone.sale!.sold);
  });

  it("checks the liquidity against what the move borrows, not the merged debt", async () => {
    const plan = await planMoveMarket(input({ existing, fit: "walletLoan", to: snap(thesis, { liquidity: usd(900) }) }));
    expect(plan.after.debt).toBeGreaterThan(usd(900));
    expect(plan.borrows).toBeLessThan(usd(900));
    expect(plan.blocked).toBeNull();
  });

  it("doesn't make the move pay down a position already past the ceiling there, short of the line", async () => {
    // 5 NVDA owing $549 on Galaxy (61%, past its 57.5% ceiling, under 62.5%); in comes 10 NVDA owing $1,080 (60%).
    const there: UserPosition = { collateral: 5n * E18, borrowShares: usd(549) * 10n ** 6n, debt: usd(549) };
    const moving: UserPosition = { collateral: 10n * E18, borrowShares: usd(1080) * 10n ** 6n, debt: usd(1080) };
    const plan = await planMoveMarket(input({ from: snap(base), to: snap(galaxy), position: moving, existing: there }));
    expect(plan.fit).toBe("none");
    expect(plan.targetLtv).toBeGreaterThan(moveCeiling(snap(galaxy)));
    expect(plan.args.maxLtv).toBeLessThanOrEqual(moveLine(snap(galaxy)));
    // Without it, the same move pays down to the ceiling.
    const alone = await planMoveMarket(input({ from: snap(base), to: snap(galaxy), position: { ...moving, debt: usd(1100), borrowShares: usd(1100) * 10n ** 6n }, fit: "walletLoan" }));
    expect(alone.targetLtv).toBe(moveCeiling(snap(galaxy)));
  });

  it("is the move alone when the existing position is empty", async () => {
    const none = await planMoveMarket(input({ fit: "walletLoan" }));
    const empty = await planMoveMarket(input({ fit: "walletLoan", existing: { collateral: 0n, borrowShares: 0n, debt: 0n } }));
    expect(empty).toEqual(none);
    expect(none.existing).toBeNull();
  });

  it("counts the existing debt toward the nudges' fit", () => {
    const from = { ...snap(galaxy), borrowApy: 0.09 } as AnyMarketSnapshot;
    const cheaperBase = { ...snap(base), borrowApy: 0.07 } as AnyMarketSnapshot;
    const onGalaxy = { collateral: 10n * E18, borrowShares: usd(500) * 10n ** 6n, debt: usd(500) };
    expect(suggestMove({ from, position: onGalaxy, targets: [cheaperBase] })?.reason).toBe("cheaper");
    // 1 NVDA owing $170 on the 77% market: merged, 11 NVDA owing $670 (34%) still fits.
    const light = { collateral: E18, borrowShares: usd(170) * 10n ** 6n, debt: usd(170) };
    expect(suggestMove({ from, position: onGalaxy, targets: [cheaperBase], existing: () => light })?.payDown).toBe(0n);
    // 1 NVDA owing $1,500 there: merged, $2,000 on $1,980 needs far more than 10% paid down.
    const deep = { collateral: E18, borrowShares: usd(1500) * 10n ** 6n, debt: usd(1500) };
    expect(movePayDown({ to: snap(base), position: onGalaxy, existing: deep })).toBeGreaterThan(usd(500));
    expect(suggestMove({ from, position: onGalaxy, targets: [cheaperBase], existing: (id) => (id === base.id ? deep : null) })).toBeNull();
  });
});

describe("suggestMove", () => {
  const cheap = (s: AnyMarketSnapshot, apy: number) => ({ ...s, borrowApy: apy }) as AnyMarketSnapshot;
  const onGalaxy = { collateral: 10n * E18, borrowShares: usd(500) * 10n ** 6n, debt: usd(500) };

  it("points a position on a delisted market at the listed target that fits best", () => {
    const from = snap(galaxy, { openCheck: "unlisted" });
    const s = suggestMove({ from, position, targets: [snap(thesis), snap(base)] });
    expect(s?.reason).toBe("delisted");
    // NVDA's 77% market takes it as it is; Thesis's would need a pay-down.
    expect(s?.to.market.key).toBe("NVDA");
    expect(s?.payDown).toBe(0n);
    // A delisted target is no target.
    expect(suggestMove({ from, position, targets: [snap(thesis, { openCheck: "unlisted" })] })).toBeNull();
  });

  it("nudges toward a market that borrows at least a point cheaper and takes the position", () => {
    const from = cheap(snap(galaxy), 0.09);
    const s = suggestMove({ from, position: onGalaxy, targets: [cheap(snap(base), 0.07)] });
    expect(s).toMatchObject({ reason: "cheaper", payDown: 0n, liquid: true });
    expect(s!.saving).toBeCloseTo(0.02, 10);
    // Half a point isn't worth it; a custom bar can say otherwise.
    expect(suggestMove({ from, position: onGalaxy, targets: [cheap(snap(base), 0.085)] })).toBeNull();
    expect(suggestMove({ from, position: onGalaxy, targets: [cheap(snap(base), 0.085)], minSaving: 0.005 })?.reason).toBe("cheaper");
  });

  it("skips a cheaper market the position needs much paid down to fit, or that can't lend it", () => {
    const from = cheap(snap(galaxy), 0.12);
    // $1,000 on $1,800 needs ~$400 paid down for Thesis: past 10% of the debt.
    expect(movePayDown({ to: snap(thesis), position })).toBeGreaterThan(usd(390));
    expect(suggestMove({ from, position, targets: [cheap(snap(thesis), 0.05)] })).toBeNull();
    expect(suggestMove({ from, position, targets: [cheap(snap(thesis), 0.05)], maxPayDown: 0.5 })?.reason).toBe("cheaper");
    expect(suggestMove({ from, position: onGalaxy, targets: [cheap(snap(base, { liquidity: usd(10) }), 0.05)] })).toBeNull();
  });

  it("doesn't nudge a position with no debt toward a cheaper rate", () => {
    const none = { collateral: 10n * E18, borrowShares: 0n, debt: 0n };
    expect(suggestMove({ from: cheap(snap(galaxy), 0.2), position: none, targets: [cheap(snap(base), 0.01)] })).toBeNull();
  });
});
