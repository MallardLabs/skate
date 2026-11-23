/**
 * Before a move is offered: Morpho must hold the USDG to flash the debt (B:L-23), and a move that lands at or past
 * the trim line says so and can go with trims off (B:I-21).
 */
import { accountAbi, accountFactoryAbi, predictAccount, usdToOraclePrice, type AccountHolder } from "@skate/sdk";
import { decodeFunctionData, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { d, nvda, snapAt } from "../trade/world.testkit";
import { moveHint, movePrepare, moveTerms } from "./MoveStrip";

const WAD = 10n ** 18n;
const E18 = 10n ** 18n;
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const account: AccountHolder = { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true, version: d.accounts!.version };
const old = predictAccount(d.previousAccounts!, owner);
// Trims from 70% LTV on this market.
const trims = { address: nvda.preLiquidation!, preLltv: (70n * WAD) / 100n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
const snap = snapAt(10, { trims });
/** 10 NVDA at $180 with `ltv` of debt against it. */
const position = (ltv: number) => {
  const debt = BigInt(Math.round(1800 * ltv * 1e6));
  return { collateral: 10n * E18, debt, borrowShares: debt * 10n ** 6n };
};

describe("Morpho must hold the USDG to move a debt (B:L-23)", () => {
  it("refuses to offer a move whose debt is more than Morpho holds idle", () => {
    const t = moveTerms({ snap, position: position(0.5), fromWallet: true, idle: 899n * 10n ** 6n });
    expect(t.blocked).toBe("Not enough USDG in Morpho to move this now.");
  });

  it("offers it when Morpho holds enough, or there's no debt", () => {
    expect(moveTerms({ snap, position: position(0.5), fromWallet: true, idle: 10_000n * 10n ** 6n }).blocked).toBeNull();
    expect(moveTerms({ snap, position: position(0), fromWallet: true, idle: 0n }).blocked).toBeNull();
  });
});

describe("a move that lands in the trim band says so (B:I-21)", () => {
  it("counts the fee a wallet move takes from the collateral", () => {
    // 69.95% before the move; the 10 bps fee in collateral tips it past 70%.
    const t = moveTerms({ snap, position: position(0.6995), fromWallet: true, idle: 10n ** 12n });
    expect(t.inBand).toBe(true);
    expect(moveTerms({ snap, position: position(0.6995), fromWallet: false, idle: 10n ** 12n }).inBand).toBe(false);
  });

  it("stays quiet clear of the line, or without trims", () => {
    expect(moveTerms({ snap, position: position(0.6), fromWallet: true, idle: 10n ** 12n }).inBand).toBe(false);
    expect(moveTerms({ snap: snapAt(10), position: position(0.75), fromWallet: true, idle: 10n ** 12n }).inBand).toBe(false);
  });

  it("switches trims off on the account before a move that asks for it", () => {
    const fromWallet = movePrepare({ deployment: d, market: nvda, account, owner, source: owner, fromOld: false, allowed: false, trimsOff: true });
    expect(fromWallet.map((t) => [t.to, decodeFunctionData({ abi: accountAbi, data: t.data }).functionName])).toEqual([[account.address, "setTrims"]]);
    expect(decodeFunctionData({ abi: accountAbi, data: fromWallet[0]!.data }).args).toEqual([nvda.params, false]);
    // Not deployed yet: the factory deploys it and switches them off in one call.
    const fresh = movePrepare({ deployment: d, market: nvda, account: { ...account, deployed: false }, owner, source: owner, fromOld: false, allowed: false, trimsOff: true });
    expect(fresh.map((t) => t.to)).toEqual([d.accounts!.factory]);
    expect(decodeFunctionData({ abi: accountFactoryAbi, data: fresh[0]!.data }).functionName).toBe("createAndCall");
    expect(movePrepare({ deployment: d, market: nvda, account, owner, source: owner, fromOld: false, allowed: false, trimsOff: false })).toEqual([]);
  });

  it("from the old account: deploys, switches trims off, then lets the new account take over", () => {
    const steps = movePrepare({ deployment: d, market: nvda, account: { ...account, deployed: false }, owner, source: old, fromOld: true, allowed: false, trimsOff: true });
    expect(steps.map((t) => t.to)).toEqual([d.accounts!.factory, account.address, old]);
    expect(decodeFunctionData({ abi: accountFactoryAbi, data: steps[0]!.data }).functionName).toBe("createAccount");
    expect(decodeFunctionData({ abi: accountAbi, data: steps[1]!.data }).functionName).toBe("setTrims");
    expect(decodeFunctionData({ abi: accountAbi, data: steps[2]!.data }).functionName).toBe("authorizeSuccessor");
  });
});

void usdToOraclePrice;

describe("trims the snapshot couldn't read may apply after a move (2026-10-29 final F-03)", () => {
  const unknown = snapAt(10, { trims: null, trimsUnknown: true });

  it("warns and offers trims off for a move with debt, wherever it lands", () => {
    expect(moveTerms({ snap: unknown, position: position(0.5), fromWallet: true, idle: 10n ** 12n })).toMatchObject({ inBand: true, trimsUnknown: true });
    expect(moveTerms({ snap: unknown, position: position(0.5), fromWallet: false, idle: 10n ** 12n }).inBand).toBe(true);
    // No debt: nothing to trim.
    expect(moveTerms({ snap: unknown, position: position(0), fromWallet: true, idle: 0n }).inBand).toBe(false);
  });

  it("says the trims couldn't be read, not that the move lands in the band", () => {
    expect(moveHint({ blocked: null, inBand: true, trimsUnknown: true }, true, false)).toBe("Couldn't read this market's trims: they may start right after.");
    expect(moveHint({ blocked: null, inBand: true, trimsUnknown: false }, true, false)).toBe("Lands in the trim band: trims can start right after.");
  });
});
