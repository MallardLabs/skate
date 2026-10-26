/** Activity reads a price for every block a row's worth needs: each collateral change's, and each chunk fill's (A:F-09). */
import type { ActivityItem } from "@skate/sdk";
import { describe, expect, it } from "vitest";
import { nvda } from "../components/trade/world.testkit";
import { blocksToPrice } from "./activity";

const E18 = 10n ** 18n;
const item = (over: Partial<ActivityItem>): ActivityItem => ({
  kind: "open",
  txHash: `0x${"cd".repeat(32)}`,
  blockNumber: 100n,
  market: nvda,
  collateralDelta: E18,
  debtDelta: 0n,
  ...over,
});

describe("blocks Activity prices", () => {
  it("includes each chunk fill's block, not only the block that placed the order", () => {
    const fill = (blockNumber: bigint) => ({ blockNumber, collateralDelta: E18, debtDelta: 0n, fee: 0n, feeCollateral: 0n });
    const order = item({ collateralDelta: 3n * E18, chunks: { total: 3, parts: [], ended: true, fills: [fill(102n), fill(101n)] } });
    expect(blocksToPrice([order, item({ blockNumber: 90n })])).toEqual([{ market: nvda, blocks: [90n, 100n, 101n, 102n] }]);
  });

  it("skips what changed no collateral", () => {
    expect(blocksToPrice([item({ collateralDelta: 0n, debtDelta: 5n })])).toEqual([]);
  });
});
