/** Each permission offer turns off exactly what it names, from the wallet (B:L-16, B:L-20, A:H660, B:L-15). */
import { accountAbi, deployments, morphoAbi } from "@skate/sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { offerTx, PermissionsStrip } from "./Permissions";

/** The strip's reads: one wallet permission left on, and the positions query (a refresh serves the last answer). */
const reads = vi.hoisted(() => ({ isPlaceholderData: false }));
vi.mock("../../lib/skate", async (actual) => {
  const { deployments } = await import("@skate/sdk");
  return {
    ...(await actual<typeof import("../../lib/skate")>()),
    useNetwork: () => ({ chainId: 46630, deployment: deployments[46630], address: "0x48b8dEC6329b6514a56BF98aC2188602D4709cF7" }),
    usePermissions: () => ({ data: { walletTo: ["0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2"], adapter: false, successors: [] } }),
    useHoldings: () => ({ data: [], isPlaceholderData: reads.isPlaceholderData }),
    useSkateClient: () => undefined,
    useRefreshSkate: () => () => {},
  };
});
vi.mock("../../lib/tx", async (actual) => ({
  ...(await actual<typeof import("../../lib/tx")>()),
  useTxRunner: () => ({ steps: null, running: false, run: async () => null, reset: () => {} }),
}));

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

describe("the strip stays up through a refresh", () => {
  it("keeps showing what's left on while the same wallet's positions reload", () => {
    reads.isPlaceholderData = false;
    expect(renderToStaticMarkup(createElement(PermissionsStrip))).toContain("Wallet permission still on");
    // Every snapshot refresh refetches the positions: a row mid-transaction must not unmount.
    reads.isPlaceholderData = true;
    expect(renderToStaticMarkup(createElement(PermissionsStrip))).toContain("Wallet permission still on");
  });
});
