/**
 * Legacy wallet bundles (Bundler3 + GeneralAdapter1): what a third party can do to them on chain, and the transaction
 * that revokes the adapter's Morpho authorization.
 */
import { decodeFunctionData, maxUint256, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { generalAdapter1Abi, morphoAbi } from "../src/abis";
import {
  buildDeleverageBundle,
  buildOpenBundle,
  buildRepayBundle,
  revokeAdapterTx,
  type Call,
  type DeleverageArgs,
  type SignedAuthorization,
} from "../src/bundles";
import { getDeployment, getMarket } from "../src/deployments";

const d = getDeployment(46630);
const market = getMarket(d, "NVDA");
const user = "0x00000000000000000000000000000000000000aa" as Address;
const ctx = { deployment: d, market, user };

const authorization: SignedAuthorization = {
  authorization: { authorizer: user, authorized: d.generalAdapter1, isAuthorized: true, nonce: 0n, deadline: 2_000_000_000n },
  signature: { v: 27, r: `0x${"11".repeat(32)}`, s: `0x${"22".repeat(32)}` },
};

const close: DeleverageArgs = {
  repayShares: 2_000n * 10n ** 12n,
  collateralToSell: maxUint256,
  // The whole position as planned: the swap settles exactly this (2026-10-29 final F-02).
  routeIn: 12n * 10n ** 18n,
  minLoanOut: 2_100n * 10n ** 6n,
  minPriceX36: 10n ** 20n,
  deadline: 2_000_000_000n,
  withdrawRest: false,
};

/** The shares morphoRepay burns in a deleverage bundle (its first call after any authorization). */
const repaidShares = (bundle: Call[]): bigint => {
  const repay = bundle.find((c) => c.callbackHash !== `0x${"00".repeat(32)}`)!;
  const { functionName, args } = decodeFunctionData({ abi: generalAdapter1Abi, data: repay.data });
  expect(functionName).toBe("morphoRepay");
  return args[2] as bigint;
};

describe("signed authorization in a bundle", () => {
  // Anyone can submit the signature to Morpho first and use up its nonce; the bundle must carry on, since the adapter
  // is then authorized anyway (a bad signature still fails later, on Morpho's "unauthorized").
  it("may revert without failing the bundle", () => {
    const bundles = [
      buildOpenBundle(ctx, {
        equityCollateral: 10n ** 18n,
        equityLoan: 0n,
        borrowAssets: 100n * 10n ** 6n,
        minCollateralOut: 10n ** 17n,
        minPriceX36: 10n ** 30n,
        deadline: 2_000_000_000n,
        authorization,
      }),
      buildDeleverageBundle(ctx, { ...close, authorization }),
      buildRepayBundle(ctx, { pull: 10n ** 6n, repayShares: maxUint256, withdrawCollateral: 0n, authorization }),
    ];
    for (const bundle of bundles) {
      const first = bundle[0]!;
      expect(first.to).toBe(d.morpho);
      expect(decodeFunctionData({ abi: morphoAbi, data: first.data }).functionName).toBe("setAuthorizationWithSig");
      expect(first.skipRevert).toBe(true);
    }
  });
});

describe("buildDeleverageBundle", () => {
  // Anyone can repay a share on the wallet's behalf; burning the planned balance would then underflow and revert.
  it("burns the live share balance on a full close", () => {
    expect(repaidShares(buildDeleverageBundle(ctx, close))).toBe(maxUint256);
    const keepAsset = { ...close, collateralToSell: 20n * 10n ** 18n, withdrawRest: true };
    expect(repaidShares(buildDeleverageBundle(ctx, keepAsset))).toBe(maxUint256);
  });

  it("burns the planned shares on a partial reduce", () => {
    const reduce = { ...close, repayShares: 500n * 10n ** 12n, collateralToSell: 3n * 10n ** 18n };
    expect(repaidShares(buildDeleverageBundle(ctx, reduce))).toBe(500n * 10n ** 12n);
  });
});

describe("revokeAdapterTx", () => {
  it("revokes the adapter's Morpho authorization from the wallet", () => {
    const tx = revokeAdapterTx(d);
    expect(tx.to).toBe(d.morpho);
    const { functionName, args } = decodeFunctionData({ abi: morphoAbi, data: tx.data as Hex });
    expect(functionName).toBe("setAuthorization");
    expect(args).toEqual([d.generalAdapter1, false]);
  });
});
