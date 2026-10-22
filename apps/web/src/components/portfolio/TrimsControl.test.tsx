/**
 * Trims show as on only where they act: the account authorized the market's pinned trim contract and its owner hasn't
 * switched them off (B:L-4). The owner can switch them either way.
 */
import { accountAbi, accountFactoryAbi, predictAccount, type AccountHolder } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { trimsOn } from "../../lib/skate";
import { d, HELD, nvda, snapAt } from "../trade/world.testkit";
import { PayoffColumn } from "./PayoffColumn";
import { setTrimsTx } from "./TrimsControl";
import { positionMetrics } from "@skate/sdk";

const WAD = 10n ** 18n;
const pinned = nvda.preLiquidation!;
const trims = { address: pinned, preLltv: (70n * WAD) / 100n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
const snap = snapAt(10, { trims });
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const account: AccountHolder = { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: 8 };

describe("trims on only where they act (B:L-4)", () => {
  it("needs the account's trimmer to be the pinned contract, and trims not switched off", () => {
    expect(trimsOn({ trimmer: pinned, off: false }, snap)).toBe(true);
    expect(trimsOn({ trimmer: getAddress("0x00000000000000000000000000000000000000aa"), off: false }, snap)).toBe(false);
    expect(trimsOn({ trimmer: null, off: false }, snap)).toBe(false);
    expect(trimsOn({ trimmer: pinned, off: true }, snap)).toBe(false);
    expect(trimsOn({ trimmer: pinned, off: false }, snapAt(10))).toBe(false);
    expect(trimsOn(undefined, snap)).toBe(false);
  });

  it("shows where trims start only when they act, else the health", () => {
    const metrics = positionMetrics(nvda, HELD, snap.oraclePrice);
    const props = { snap, chart: { leverage: 2, liqPrice: 100, equityUsd: 9000 }, before: { metrics, debt: HELD.debt }, after: null, swapCost: null, onShare: () => {} };
    expect(renderToStaticMarkup(<PayoffColumn {...props} trims />)).toContain("Trims from");
    const off = renderToStaticMarkup(<PayoffColumn {...props} trims={false} />);
    expect(off).not.toContain("Trims from");
    expect(off).toContain("Health");
  });
});

describe("switching trims (B:L-4)", () => {
  it("calls setTrims on the account", () => {
    const tx = setTrimsTx(d, nvda, account, false);
    expect(tx.to).toBe(account.address);
    expect(decodeFunctionData({ abi: accountAbi, data: tx.data })).toMatchObject({ functionName: "setTrims", args: [nvda.params, false] });
  });

  it("deploys the current account through the factory first when needed", () => {
    const tx = setTrimsTx(d, nvda, { ...account, deployed: false }, true);
    expect(tx.to).toBe(d.accounts!.factory);
    expect(decodeFunctionData({ abi: accountFactoryAbi, data: tx.data }).functionName).toBe("createAndCall");
  });
});
