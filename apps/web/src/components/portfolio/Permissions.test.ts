/** Each permission offer turns off exactly what it names, from the wallet (B:L-16, B:L-20, A:H660, B:L-15). */
import { accountAbi, deployments, morphoAbi } from "@skate/sdk";
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { offerTx } from "./Permissions";

const d = deployments[46630]!;
const acct = getAddress("0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2");
const old = getAddress("0xb36a94fB7bCfBf1ccD10C96C5E2e44BFfEcA59E3");

describe("turning a permission off", () => {
  it("takes an account's permission on the wallet back on Morpho", () => {
    const tx = offerTx({ kind: "account", account: acct }, d.morpho, d.generalAdapter1);
    expect(tx.to).toBe(d.morpho);
    expect(decodeFunctionData({ abi: morphoAbi, data: tx.data })).toMatchObject({ functionName: "setAuthorization", args: [acct, false] });
  });

  it("takes Morpho's adapter's permission back", () => {
    const tx = offerTx({ kind: "adapter" }, d.morpho, d.generalAdapter1);
    expect(tx.to).toBe(d.morpho);
    expect(decodeFunctionData({ abi: morphoAbi, data: tx.data })).toMatchObject({ functionName: "setAuthorization", args: [d.generalAdapter1, false] });
  });

  it("has the old account take its successor's permission back", () => {
    const tx = offerTx({ kind: "successor", from: old, to: acct }, d.morpho, d.generalAdapter1);
    expect(tx.to).toBe(old);
    expect(decodeFunctionData({ abi: accountAbi, data: tx.data }).functionName).toBe("revokeSuccessor");
  });
});
