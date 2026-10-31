/** Each permission offer turns off exactly what it names, from the wallet (B:L-16, B:L-20, A:H660, B:L-15). */
import { accountAbi, deployments, morphoAbi } from "@skate/sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { offerTx, PermissionsStrip } from "./Permissions";

/**
 * The strip's reads: one wallet permission left on (or `permissions`), and the positions query, priced and not (a
 * refresh serves the last answer).
 */
const reads = vi.hoisted(() => ({ isPlaceholderData: false, unknown: false, permissions: null as unknown, unpriced: [] as unknown[] }));
vi.mock("../../lib/skate", async (actual) => {
  const { deployments } = await import("@skate/sdk");
  return {
    ...(await actual<typeof import("../../lib/skate")>()),
    useNetwork: () => ({ chainId: 46630, deployment: deployments[46630], address: "0x48b8dEC6329b6514a56BF98aC2188602D4709cF7" }),
    usePermissions: () => ({
      data: reads.permissions ?? { walletTo: ["0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2"], adapter: false, successors: [], unknown: reads.unknown },
    }),
    useHoldings: () => ({ data: [], isPlaceholderData: reads.isPlaceholderData }),
    useUnpricedHoldings: () => ({ data: { views: [], unpriced: reads.unpriced, unpricedUnread: [], unreadMarkets: [] }, isPlaceholderData: reads.isPlaceholderData }),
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

describe("a permission read that failed says so (2026-10-29 final F-10)", () => {
  it("says it couldn't check, beside what it could read", () => {
    reads.isPlaceholderData = false;
    reads.unknown = true;
    const html = renderToStaticMarkup(createElement(PermissionsStrip));
    expect(html).toContain("Couldn&#x27;t check your Morpho permissions");
    expect(html).toContain("Wallet permission still on");
    reads.unknown = false;
    expect(renderToStaticMarkup(createElement(PermissionsStrip))).not.toContain("Couldn&#x27;t check");
  });
});

describe("a position on a market with no price still needs its permission (N-8)", () => {
  it("keeps Morpho's adapter while the wallet's only position is on a market with no price", () => {
    reads.isPlaceholderData = false;
    reads.permissions = { walletTo: [], adapter: true, successors: [] };
    const wallet = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
    // What the strip reads of the position: who holds it, and that it holds something.
    reads.unpriced = [{ key: "NVDA:wallet", holder: { kind: "wallet", address: wallet }, position: { collateral: 10n ** 18n, debt: 0n, borrowShares: 0n } }];
    expect(renderToStaticMarkup(createElement(PermissionsStrip))).not.toContain("Morpho&#x27;s adapter still allowed");
    // Once it's gone, the adapter is offered back.
    reads.unpriced = [];
    expect(renderToStaticMarkup(createElement(PermissionsStrip))).toContain("Morpho&#x27;s adapter still allowed");
    reads.permissions = null;
  });
});
