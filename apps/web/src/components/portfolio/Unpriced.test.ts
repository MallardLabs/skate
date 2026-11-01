/**
 * A market whose oracle or feed can't price it keeps both price-free exits in the app (2026-10-29 final F-01): closing
 * by repaying from the wallet, and selling the whole position with skate9's fee taken in collateral. Everything that
 * needs a price refuses it by name.
 */
import { accountAbi, holdersOf, planRepayClose, planUnpricedClose, predictAccount, type AccountHolder, type UnpricedMarketSnapshot } from "@skate/sdk";
import { decodeFunctionData, getAddress, maxUint256 } from "viem";
import { describe, expect, it } from "vitest";
import { d, fakeChain } from "../../lib/chain.testkit";
import { unpricedCloseTx } from "../../lib/positionTx";
import { nvda, quoter } from "../trade/world.testkit";
import { freshAny, freshState } from "./actions";

const E18 = 10n ** 18n;
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const account: AccountHolder = { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version };
const ref = holdersOf(d, owner).find((r) => r.role === "current")!;
// Morpho's position(id, user): supply shares, borrow shares, collateral. 10 NVDA owing 900 USDG on the fake's totals.
const { client } = fakeChain({ oracleReverts: ["NVDA"], answers: { position: [0n, 900n * 10n ** 12n, 10n * E18] } });
const ctx = { client, deployment: d, view: { market: nvda, snap: { trims: null }, ref, key: "NVDA", tradeFeeBps: 10, holder: account }, holder: account };

describe("a market with no price closes the price-free ways (2026-10-29 final F-01)", () => {
  it("refuses a fresh read for anything that needs a price, by name", async () => {
    await expect(freshState(ctx as never, { exit: true })).rejects.toThrow("No oracle price for NVDA right now.");
  });

  it("re-reads it as it is for a close that needs none, and both closes plan on it", async () => {
    const f = await freshAny(ctx as never, { exit: true });
    expect(f.snap.priceUnavailable).toBe(true);
    expect(f.position.collateral).toBe(10n * E18);
    expect(f.tradeFeeBps).toBe(10);
    // Repay from the wallet: every share, all the collateral back less skate9's fee in it.
    const repay = planRepayClose(f);
    expect(repay).toMatchObject({ closes: true, args: { repayShares: maxUint256, withdrawCollateral: maxUint256 } });
    expect(repay.returned).toBeLessThan(10n * E18);
    // Sell it all through the account, which takes the fee in collateral first and holds the sale to the quote.
    const sale = await planUnpricedClose({ ...f, snap: f.snap as UnpricedMarketSnapshot, quoter });
    expect(sale.feeCollateral).toBeGreaterThan(0n);
    const tx = unpricedCloseTx(d, nvda, account, sale);
    expect(tx.to).toBe(account.address);
    const call = decodeFunctionData({ abi: accountAbi, data: tx.data });
    expect(call.functionName).toBe("reduce");
    expect((call.args![0] as { collateralToSell: bigint }).collateralToSell).toBe(maxUint256);
  });
});
