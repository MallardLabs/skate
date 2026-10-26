/**
 * Portfolio's increases (Leverage up, Add and keep) hold to their preview like Trade's: skate9's fee no higher than
 * shown, signed as the cap (A:F-03, B:L-14), and the fresh plan within PREVIEW_TOLERANCE_BPS of the preview (B:L-13).
 */
import { planIncrease } from "@skate/sdk";
import { describe, expect, it } from "vitest";
import { HELD, quoter, snapAt } from "../components/trade/world.testkit";
import { addFeeBps, assertMatchesPreview, FEE_ROSE, planShownIncrease, PLAN_MOVED, type ShownAdd } from "./positionTx";
import { increaseOptions } from "./skate";

const E18 = 10n ** 18n;
const leverUp = (fee: number, position = HELD) => ({ snap: snapAt(fee), position, targetLeverage: 3, ...increaseOptions(snapAt(fee)), tradeFeeBps: fee, quoter });
const addKeep = (fee: number, position = HELD) => ({ ...leverUp(fee, position), addCollateral: 10n * E18, targetLeverage: 2 });

async function shownOf(p: Parameters<typeof planIncrease>[0]): Promise<ShownAdd> {
  const plan = await planIncrease(p);
  return { feeBps: p.tradeFeeBps ?? 0, borrowAssets: plan.args.borrowAssets, leverage: plan.preview.metrics.leverage };
}

describe("Portfolio increases sign no more than the shown fee (A:F-03, B:L-14)", () => {
  for (const [name, plan] of [
    ["Leverage up", leverUp],
    ["Add and keep", addKeep],
  ] as const) {
    it(`${name}: refuses a fee that went up, and caps at today's otherwise`, async () => {
      const shown = await shownOf(plan(10));
      await expect(planShownIncrease(shown, plan(100))).rejects.toThrow(FEE_ROSE);
      expect((await planShownIncrease(shown, plan(10))).args.maxFeeBps).toBe(10);
      expect((await planShownIncrease(shown, plan(5))).args.maxFeeBps).toBe(5);
    });
  }

  it("never plans with more than the shown fee", () => {
    expect(addFeeBps({ feeBps: 10 }, 10)).toBe(10);
    expect(addFeeBps({ feeBps: 10 }, 1)).toBe(1);
    expect(() => addFeeBps({ feeBps: 10 }, 11)).toThrow(FEE_ROSE);
  });
});

describe("Portfolio increases refuse a plan the preview didn't show (B:L-13)", () => {
  it("refuses Leverage up sized on a position read wrong at send time", async () => {
    const shown = await shownOf(leverUp(10));
    const phantom = { ...HELD, collateral: HELD.collateral + 50n * E18 };
    await expect(planShownIncrease(shown, leverUp(10, phantom))).rejects.toThrow(PLAN_MOVED);
  });

  it("takes a fresh plan within the tolerance and refuses one past it", () => {
    const shown: ShownAdd = { feeBps: 10, borrowAssets: 10_000n * 10n ** 6n, leverage: 2 };
    expect(() => assertMatchesPreview(shown, { borrowAssets: 10_099n * 10n ** 6n, leverage: 2.019 })).not.toThrow();
    expect(() => assertMatchesPreview(shown, { borrowAssets: 10_101n * 10n ** 6n, leverage: 2 })).toThrow(PLAN_MOVED);
    expect(() => assertMatchesPreview(shown, { borrowAssets: 9_899n * 10n ** 6n, leverage: 2 })).toThrow(PLAN_MOVED);
    expect(() => assertMatchesPreview(shown, { borrowAssets: 10_000n * 10n ** 6n, leverage: 2.03 })).toThrow(PLAN_MOVED);
    expect(() => assertMatchesPreview(shown, { borrowAssets: 10_000n * 10n ** 6n, leverage: Number.NaN })).toThrow(PLAN_MOVED);
  });
});
