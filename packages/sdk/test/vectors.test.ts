/**
 * Shared vectors (audit SK-17): the oracle limits and the increase sizing the SDK computes, pinned in
 * contracts/test/vectors/oracle-limits.json. The contract tests check the same file against their planner mirror
 * (SkateMev.t.sol) and against the account factory's own swap bound, so the SDK, the mirror and the contract can't
 * drift apart unnoticed. Regenerate after an intended change with `UPDATE_VECTORS=1 pnpm vitest run test/vectors.test.ts`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import type { SkateMarket } from "../src/deployments";
import { increaseSwapValue } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import { oracleFloorX36, oracleMinOut } from "../src/swap";

const FILE = new URL("../../../contracts/test/vectors/oracle-limits.json", import.meta.url);
const ZERO = getAddress("0x0000000000000000000000000000000000000000");

const marketWith = (decimals: number) =>
  ({
    collateral: { address: ZERO, symbol: "X", decimals, feed: ZERO },
    loan: { address: ZERO, symbol: "USDG", decimals: 6, feed: ZERO },
  }) as unknown as SkateMarket;

/** syrupUSDG, cbBTC, a stock and a cheap 18-decimal token, priced in USDG (6 decimals). */
const PRICES: [number, number][] = [
  [6, 1.0145],
  [8, 81_267.42],
  [18, 136.93],
  [18, 0.0123],
];
const TOLERANCES = [0, 30, 180, 500, 2_000];

function build() {
  const floor = { price: [] as string[], buy: [] as boolean[], tolBps: [] as string[], amountIn: [] as string[], floorX36: [] as string[], minOut: [] as string[] };
  for (const [decimals, usd] of PRICES) {
    const price = usdToOraclePrice(marketWith(decimals), usd);
    for (const buy of [true, false]) {
      for (const tol of TOLERANCES) {
        const amounts = buy ? [1n, 1_234_567_890n] : [1n, 3n * 10n ** BigInt(decimals) + 7n];
        for (const amountIn of amounts) {
          const dir = buy ? "buyCollateral" : "sellCollateral";
          floor.price.push(price.toString());
          floor.buy.push(buy);
          floor.tolBps.push(String(tol));
          floor.amountIn.push(amountIn.toString());
          floor.floorX36.push(oracleFloorX36(price, dir, tol).toString());
          floor.minOut.push(oracleMinOut(amountIn, price, dir, tol).toString());
        }
      }
    }
  }
  const size = { leverageBps: [] as string[], equity: [] as string[], collateralValue: [] as string[], feeBps: [] as string[], value: [] as string[] };
  for (const L of [15_000n, 30_000n, 50_000n, 120_000n]) {
    for (const eq of [1_000_000n, 123_456_789_012n]) {
      // Opening from USDG (nothing held yet) and from the collateral itself (all of the equity held).
      for (const V0 of [0n, eq]) {
        for (const fee of [5n, 8n, 30n, 100n]) {
          size.leverageBps.push(L.toString());
          size.equity.push(eq.toString());
          size.collateralValue.push(V0.toString());
          size.feeBps.push(fee.toString());
          size.value.push(increaseSwapValue(L, eq, V0, fee).toString());
        }
      }
    }
  }
  return { floor, size };
}

describe("shared vectors", () => {
  it("match what the contract tests check", () => {
    const v = build();
    if (process.env.UPDATE_VECTORS) writeFileSync(FILE, JSON.stringify(v, null, 2) + "\n");
    expect(JSON.parse(readFileSync(FILE, "utf8"))).toEqual(v);
  });
});
