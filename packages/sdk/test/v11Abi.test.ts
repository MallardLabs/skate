/**
 * Contracts v11 source (2026-10-29 remediation) adds to the factory's ABI: checkFill (S-02: whether an order may still
 * fill, a pool change ending it), BadMarket (S-14), and setClosures' bounds (S-11). Their selectors match the
 * Solidity signatures, and the new error decodes wherever an account call's revert is read.
 */
import { decodeErrorResult, encodeErrorResult, encodeFunctionData, toFunctionSelector, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbi, accountFactoryAbi } from "../src/abis";

const ID = `0x${"11".repeat(32)}` as Hex;
const KEEPER = "0x00000000000000000000000000000000000000ee";

describe("v11 factory ABI", () => {
  it("encodes the new views as the contract declares them", () => {
    const selector = (data: Hex) => data.slice(0, 10);
    expect(selector(encodeFunctionData({ abi: accountFactoryAbi, functionName: "checkFill", args: [ID, KEEPER, 2n] }))).toBe(
      toFunctionSelector("checkFill(bytes32,address,uint256)"),
    );
    expect(selector(encodeFunctionData({ abi: accountFactoryAbi, functionName: "MAX_CLOSURE_LENGTH" }))).toBe(toFunctionSelector("MAX_CLOSURE_LENGTH()"));
    expect(selector(encodeFunctionData({ abi: accountFactoryAbi, functionName: "MAX_CALENDAR_AHEAD" }))).toBe(toFunctionSelector("MAX_CALENDAR_AHEAD()"));
  });

  it("decodes BadMarket and SessionClosed from an account call's revert", () => {
    for (const errorName of ["BadMarket", "SessionClosed"] as const) {
      const data = encodeErrorResult({ abi: accountFactoryAbi, errorName });
      expect(data).toBe(toFunctionSelector(`${errorName}()`));
      expect(decodeErrorResult({ abi: accountAbi, data }).errorName).toBe(errorName);
    }
  });
});
