/**
 * Exits when the oracle sits far above the pool (a frozen price): the default sale limit refuses, a confirmed wider
 * limit (up to the account's 20%) plans with its worst case shown (B:L-12), and past that the no-sale path takes
 * collateral out to sell elsewhere, then repays what the wallet holds (B:M-2).
 */
import { collateralValue, planClose, planDecrease, PriceDeviationError, usdToOraclePrice, WAD } from "@skate/sdk";
import { getAddress, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import { keepOwnTrims, readTrimState, withOwnTrims } from "../../lib/skate";
import { d, HELD, nvda, quoter, snapAt } from "../trade/world.testkit";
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

  it("stays under a trim contract the account still authorizes, though its factory lists another now (2026-10-24 #17)", async () => {
    // A v8 account that authorized a harsh contract (the v8 factory takes one up to 10 points early), whose factory
    // lists the gentler pinned one now. Repaying doesn't sync trims, so the harsh one can trim until someone does.
    const pin = { address: nvda.preLiquidation!, preLltv: (74n * WAD) / 100n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
    const harsh = { address: getAddress("0x00000000000000000000000000000000000000dd"), preLltv: (67n * WAD) / 100n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
    const lines: Record<string, typeof pin> = { [pin.address.toLowerCase()]: pin, [harsh.address.toLowerCase()]: harsh };
    const client = (named: string) =>
      ({
        readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
          if (functionName === "trimmer") return harsh.address;
          if (functionName === "trimsOff") return false;
          if (functionName === "trimmerFor") return named;
          if (functionName === "preLiquidationParams") return lines[address.toLowerCase()];
          throw new Error(functionName);
        },
      }) as never;
    const account = getAddress("0x00000000000000000000000000000000000000ab");
    const ltvAfter = (w: { args: { withdrawCollateral: bigint } }) =>
      (HELD.debt * WAD) / (((HELD.collateral - w.args.withdrawCollateral) * 240n) / 10n ** 12n);
    for (const named of [pin.address, zeroAddress]) {
      const s = await readTrimState(client(named), account, nvda, d.previousAccounts!.factory);
      const view = withOwnTrims({ snap: frozen(240, { trims: pin }), market: nvda }, s);
      const shown = exitWithdraw(view.snap, HELD, { tradeFeeBps: 10 }, view.heldTrims)!;
      expect(ltvAfter(shown), named).toBeLessThanOrEqual(harsh.preLltv - WITHDRAW_HEADROOM);
      // The build plans again from a fresh snapshot, on the same lines.
      const signed = exitWithdraw(keepOwnTrims(frozen(240, { trims: pin }), view), HELD, { tradeFeeBps: 10 }, view.heldTrims)!;
      expect(ltvAfter(signed), named).toBeLessThanOrEqual(harsh.preLltv - WITHDRAW_HEADROOM);
    }
  });

  it("repays what the wallet holds when it can't cover the whole debt", () => {
    const r = partialRepay(snapAt(10), HELD, 2_500n * E6)!;
    expect(r.args.pull).toBe(2_500n * E6);
    expect(r.args.withdrawCollateral).toBe(0n);
    expect(r.preview.debt).toBeLessThan(HELD.debt);
    expect(partialRepay(snapAt(10), HELD, 0n)).toBeNull();
  });
});

describe("exits plan again at send time, for the end the user picked (2026-10-24 #19)", () => {
  it("a reduce planned again after the price fell sells more, lands at the leverage picked, and keeps its oracle floor", async () => {
    const shown = await planDecrease({ snap: snapAt(10), position: HELD, targetLeverage: 1.5, tradeFeeBps: 10, quoter });
    const lower = snapAt(10, { oraclePrice: usdToOraclePrice(nvda, 178), priceUsd: 178 });
    const signed = await planDecrease({ snap: lower, position: HELD, targetLeverage: 1.5, tradeFeeBps: 10, quoter });
    expect(signed.args.collateralToSell).toBeGreaterThan(shown.args.collateralToSell);
    expect(signed.preview.metrics.leverage).toBeCloseTo(1.5, 1);
    expect(shown.preview.metrics.leverage).toBeCloseTo(1.5, 1);
    // What the account must get for it is set from the fresh oracle, not the preview's sale.
    expect(signed.args.minLoanOut).toBeGreaterThanOrEqual((collateralValue(signed.args.collateralToSell, lower.oraclePrice) * 98n) / 100n);
  });
});
