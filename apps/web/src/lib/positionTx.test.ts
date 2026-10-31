/**
 * Portfolio's increases (Leverage up, Add and keep) hold to their preview like Trade's: skate9's fee no higher than
 * shown, signed as the cap (A:F-03, B:L-14), and the fresh plan within PREVIEW_TOLERANCE_BPS of the preview (B:L-13).
 */
import { deployments, planIncrease, predictAccount, sweepRouterTx, vaultRouterAbi, type AccountHolder } from "@skate/sdk";
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { d, HELD, nvda, quoter, snapAt } from "../components/trade/world.testkit";
import { addFeeBps, assertMatchesPreview, FEE_ROSE, planShownIncrease, PLAN_MOVED, sweepFirst, type ShownAdd } from "./positionTx";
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

describe("the preview check's floor is one whole loan token, whatever its decimals (D-07)", () => {
  it("lets a tiny borrow on an 18-decimal loan token move by less than one token", () => {
    const shown: ShownAdd = { feeBps: 10, borrowAssets: 10n ** 15n, leverage: 2 };
    expect(() => assertMatchesPreview(shown, { borrowAssets: 2n * 10n ** 15n, leverage: 2 }, 18)).not.toThrow();
    // USDG's 6 decimals: one whole USDG, as before.
    expect(() => assertMatchesPreview({ ...shown, borrowAssets: 1_000_000n }, { borrowAssets: 1_020_000n, leverage: 2 })).toThrow(PLAN_MOVED);
    expect(() => assertMatchesPreview({ ...shown, borrowAssets: 1_000_000n }, { borrowAssets: 1_020_000n, leverage: 2 }, 6)).toThrow(PLAN_MOVED);
  });
});

describe("an account's whole close sweeps UniversalRouter's collateral to the wallet first (2026-10-29 final F-02)", () => {
  const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
  const account: AccountHolder = { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: 10 };
  /** UniversalRouter holds `parked` of every collateral. */
  const client = (parked: bigint) => {
    const reads: string[] = [];
    const c = {
      readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
        reads.push(functionName);
        if (functionName === "balanceOf" && args?.[0] === d.uniswap.universalRouter) return parked;
        throw new Error(functionName);
      },
    };
    return { reads, client: c as never };
  };

  it("sweeps whatever the router holds to the wallet, and nothing when it holds none", async () => {
    const step = sweepFirst(client(5n).client, d, nvda, account, owner)!;
    expect(step.label).toBe("Clear the swap route");
    expect(await step.tx()).toEqual(sweepRouterTx(d, nvda, owner));
    expect(await sweepFirst(client(0n).client, d, nvda, account, owner)!.tx()).toBeNull();
  });

  it("asks nothing of a wallet's bundle, which settles exactly what it sells", () => {
    expect(sweepFirst(client(5n).client, d, nvda, { kind: "wallet", address: owner }, owner)).toBeUndefined();
  });

  it("reads nothing on a mirror deployment, which doesn't sell through UniversalRouter", async () => {
    const base = deployments[84532]!;
    const c = client(5n);
    const stock = base.markets.find((m) => !m.vault)!;
    const mirrorAccount: AccountHolder = { kind: "account", address: predictAccount(base.accounts!, owner), deployed: true, version: 10 };
    expect(await sweepFirst(c.client, base, stock, mirrorAccount, owner)!.tx()).toBeNull();
    expect(c.reads).toEqual([]);
  });

  it("takes shares parked in the vault router back as shares before an Earn close that redeems all it holds", async () => {
    const vault = d.markets.find((m) => m.vault)!;
    const sliver = 10n ** BigInt(vault.collateral.decimals - 2);
    const parked = (n: bigint) => ({
      readContract: async ({ address, functionName, args }: { address: string; functionName: string; args?: readonly unknown[] }) => {
        if (functionName === "balanceOf" && address === vault.collateral.address && args?.[0] === d.vaultRouter) return n;
        throw new Error(functionName);
      },
    }) as never;
    const step = sweepFirst(parked(5n * 10n ** BigInt(vault.collateral.decimals)), d, vault, account, owner)!;
    const tx = (await step.tx())!;
    expect(tx.to).toBe(d.vaultRouter);
    // An exact redeem of a sliver: the router hands the caller every other share it holds.
    expect(decodeFunctionData({ abi: vaultRouterAbi, data: tx.data })).toMatchObject({ functionName: "redeem", args: [vault.collateral.address, owner, sliver, 1n] });
    expect(await sweepFirst(parked(sliver), d, vault, account, owner)!.tx()).toBeNull();
    // An account whose vault leg pulls exactly what it sold (v11 on a pull router) needs none.
    expect(sweepFirst(parked(5n), { ...d, vaultRouterPull: true }, vault, { ...account, version: 11 }, owner)).toBeUndefined();
  });
});
