import { describe, expect, it } from "vitest";
import { buildActivity, type MorphoEvent, type MorphoLog } from "../src/activity";
import type { SkateMarket } from "../src/deployments";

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
