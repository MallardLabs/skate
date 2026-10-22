/**
 * Cost basis prices every action at its own block: a chunk order's later fills, folded into the order's one entry,
 * each at the block it filled in, not the block that placed the order (A:F-09). And one holder's history never mixes
 * into another's position in the same market.
 */
import { usdToOraclePrice, type ActivityItem } from "@skate/sdk";
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { nvda } from "../components/trade/world.testkit";
import { basisBlocks, costBasis } from "./pnl";
import { positionLeg } from "@skate/sdk";

const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const price = (usd: number) => usdToOraclePrice(nvda, usd);
const account = getAddress("0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2");
const wallet = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");

/** A 3-chunk order placed at block 1000 ($100), filled at 1001 ($110) and 1002 ($120): 10 NVDA per chunk. */
const order: ActivityItem = {
  kind: "open",
  txHash: "0x01",
  blockNumber: 1000n,
  market: nvda,
  holder: account,
  collateralDelta: 30n * E18,
  debtDelta: 1_800n * E6,
  chunks: {
    total: 3,
    parts: [],
    ended: true,
    fills: [
      { blockNumber: 1001n, collateralDelta: 10n * E18, debtDelta: 600n * E6, fee: 0n, feeCollateral: 0n },
      { blockNumber: 1002n, collateralDelta: 10n * E18, debtDelta: 700n * E6, fee: 0n, feeCollateral: 0n },
    ],
  },
  before: { collateral: 0n, borrowShares: 0n },
  after: { collateral: 30n * E18, borrowShares: 1n },
};
const prices = new Map([
  [1000n, price(100)],
  [1001n, price(110)],
  [1002n, price(120)],
]);

describe("each chunk fill at its own price (A:F-09)", () => {
  it("prices the placing transaction's own part at its block and each fill at its own", () => {
    // 10 NVDA at $100 less $500, at $110 less $600, at $120 less $700: $500 each.
    expect(costBasis([order], (b) => prices.get(b))).toBe(1_500n * E6);
  });

  it("asks for every fill's block", () => {
    expect(basisBlocks([order])).toEqual([1000n, 1001n, 1002n]);
  });

  it("waits for a fill's price like any other", () => {
    expect(costBasis([order], (b) => (b === 1002n ? undefined : prices.get(b)))).toBeNull();
  });
});

describe("one holder's history only", () => {
  it("leaves a wallet deposit out of the account's position in the same market", () => {
    const dust: ActivityItem = {
      kind: "open",
      txHash: "0x02",
      blockNumber: 1003n,
      market: nvda,
      holder: wallet,
      collateralDelta: 1n,
      debtDelta: 0n,
      before: { collateral: 0n, borrowShares: 0n },
      after: { collateral: 1n, borrowShares: 0n },
    };
    // Newest first, as readActivity returns it.
    const leg = positionLeg([dust, order], nvda, account);
    expect(leg).toEqual([order]);
    expect(costBasis(leg, (b) => prices.get(b))).toBe(1_500n * E6);
  });
});
