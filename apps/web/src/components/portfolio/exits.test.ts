/**
 * Exits when the oracle sits far above the pool (a frozen price): the default sale limit refuses, a confirmed wider
 * limit (up to the account's 20%) plans with its worst case shown (B:L-12), and past that the no-sale path takes
 * collateral out to sell elsewhere, then repays what the wallet holds (B:M-2).
 */
import { planClose, planDecrease, PriceDeviationError, usdToOraclePrice, WAD } from "@skate/sdk";
import { describe, expect, it } from "vitest";
import { HELD, nvda, quoter, snapAt } from "../trade/world.testkit";
import { exitWithdraw, partialRepay, WITHDRAW_HEADROOM, wideExit, withdrawTarget } from "./exits";

const E6 = 10n ** 6n;
/** The pool trades at $180 while the oracle is frozen at `oracle`. */
const frozen = (oracle: number, over = {}) => snapAt(10, { oraclePrice: usdToOraclePrice(nvda, oracle), priceUsd: oracle, ...over });

describe("a wider sale limit, only when asked (B:L-12)", () => {
  it("refuses a close 10% under the oracle at the default, plans it at the wide limit with its worst case", async () => {
    const snap = frozen(200);
    await expect(planClose({ snap, position: HELD, receive: "loan", tradeFeeBps: 10, quoter })).rejects.toBeInstanceOf(PriceDeviationError);
    const p = await planClose({ snap, position: HELD, receive: "loan", tradeFeeBps: 10, quoter, ...wideExit(true) });
    expect(p.preview.worstCaseSwapCost).toBeGreaterThan(0n);
    expect(p.preview.maxLossBps).toBeLessThanOrEqual(2_000);
  });

  it("widens a reduce the same way, and leaves the default alone otherwise", async () => {
    const snap = frozen(200);
    await expect(planDecrease({ snap, position: HELD, targetLeverage: 1.5, tradeFeeBps: 10, quoter })).rejects.toBeInstanceOf(PriceDeviationError);
    await planDecrease({ snap, position: HELD, targetLeverage: 1.5, tradeFeeBps: 10, quoter, ...wideExit(true) });
    expect(wideExit(false)).toEqual({});
  });

  it("still refuses past the account's 20%", async () => {
    await expect(planClose({ snap: frozen(240), position: HELD, receive: "loan", tradeFeeBps: 10, quoter, ...wideExit(true) })).rejects.toBeInstanceOf(
      PriceDeviationError,
    );
  });
});

describe("the no-sale path: withdraw, sell elsewhere, repay (B:M-2)", () => {
  it("aims a withdrawal a few points under the trim line, or the LLTV without trims", () => {
    const trims = { address: nvda.preLiquidation!, preLltv: (74n * WAD) / 100n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
    expect(withdrawTarget(snapAt(10, { trims }))).toBe(trims.preLltv - WITHDRAW_HEADROOM);
    expect(withdrawTarget(snapAt(10))).toBe(nvda.params.lltv - WITHDRAW_HEADROOM);
  });

  it("takes out what keeps the position at that LTV, at the oracle price", () => {
    const snap = frozen(240);
    const w = exitWithdraw(snap, HELD, { tradeFeeBps: 10 })!;
    expect(w.args.withdrawCollateral).toBeGreaterThan(0n);
    expect(w.args.pull).toBe(0n);
    const ltv = (HELD.debt * WAD) / ((HELD.collateral - w.args.withdrawCollateral) * 240n / 10n ** 12n);
    expect(ltv).toBeLessThanOrEqual(withdrawTarget(snap));
  });

  it("offers nothing when the position already sits at the target", () => {
    expect(exitWithdraw(frozen(100), HELD, { tradeFeeBps: 10 })).toBeNull();
  });

  it("repays what the wallet holds when it can't cover the whole debt", () => {
    const r = partialRepay(snapAt(10), HELD, 2_500n * E6)!;
    expect(r.args.pull).toBe(2_500n * E6);
    expect(r.args.withdrawCollateral).toBe(0n);
    expect(r.preview.debt).toBeLessThan(HELD.debt);
    expect(partialRepay(snapAt(10), HELD, 0n)).toBeNull();
  });
});
