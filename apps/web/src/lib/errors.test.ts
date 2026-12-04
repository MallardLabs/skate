/**
 * Every refusal from a skate9 account or its factory reads as a plain sentence (B:I-22), with no promise that doesn't
 * hold (B:L-12), and a move that Morpho can't fund or that runs on used signatures says so (B:L-23, 10-19:SIG-3).
 */
import { accountAbi, universalRouterAbi, v4QuoterAbi } from "@skate/sdk";
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  HttpRequestError,
  parseAbi,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";
import { friendlyError } from "./errors";

/** A revert as the RPC reports it from estimateGas: the error's data on the error, or deeper in its causes. */
const reverted = (data: Hex) => Object.assign(new Error("execution reverted"), { cause: { data } });
const accountError = (errorName: string, args?: readonly unknown[]) =>
  reverted(encodeErrorResult({ abi: accountAbi, errorName, args } as never));

describe("account and factory errors in words (B:I-22)", () => {
  const cases: [string, readonly unknown[] | undefined, string][] = [
    ["FeeAboveMax", [100n, 10n], "skate9's fee went up. Check the new preview."],
    ["Expired", undefined, "Took too long. Nothing was traded."],
    ["NotOwner", undefined, "This account belongs to another wallet. Switch wallets and try again."],
    ["NoOrder", undefined, "No order is filling here."],
    ["TooSoon", undefined, "Too soon for the next chunk."],
    ["NotExpired", undefined, "This order hasn't run out yet."],
    ["NotKeeper", undefined, "Only skate9's keeper fills chunks."],
    ["RevokeFailed", undefined, "Permission wasn't handed back. Nothing moved."],
    ["RouterNotAllowed", undefined, "Route isn't allowed. Nothing was traded."],
    ["NotAuthorized", undefined, "Signatures already used. Sign again."],
    ["SessionClosed", undefined, "Market is closed. Fills resume when it opens."],
    ["LtvTooHigh", undefined, "Would land above your LTV limit. Nothing was traded."],
    ["ReservedSpent", undefined, "Would spend your open order's deposit. Cancel the order first."],
    ["PoolBelowOracle", undefined, "Pool trades far under the oracle, so the price may be stale. Try again later."],
    ["PriceBehind", [1n, 2n], "Pool trades far under the oracle, so the price may be stale. Try again later."],
    ["BadDelay", undefined, "Too soon for this change."],
    ["BadGuard", undefined, "This market's price guard isn't set."],
    ["Reentrancy", undefined, "Refused a nested call. Nothing was traded."],
    ["OrderExists", undefined, "This market already has an order filling."],
  ];
  for (const [name, args, text] of cases) {
    it(name, () => expect(friendlyError(accountError(name, args), { symbol: "NVDA" })).toBe(text));
  }

  it("says what NothingToDo means where it happened, not a vault's refusal", () => {
    expect(friendlyError(accountError("NothingToDo"), { symbol: "NVDA", exit: true })).toBe("Nothing to change here.");
    expect(friendlyError(accountError("NothingToDo"), { symbol: "NVDA", move: true })).toBe("Nothing left to move here.");
  });

  it("names any other refusal it decodes", () => {
    expect(friendlyError(accountError("NotSuccessor"), {})).toBe("Move isn't ready yet. Try again later.");
    const notMorpho = encodeErrorResult({ abi: [{ type: "error", name: "NotMorpho", inputs: [] }], errorName: "NotMorpho" });
    expect(friendlyError(reverted(notMorpho), {})).toBe("Refused (NotMorpho). Nothing was traded.");
    const router = encodeErrorResult({ abi: universalRouterAbi, errorName: "V4TooMuchRequested", args: [1n, 2n] });
    expect(friendlyError(reverted(router), {})).toBe("Refused (V4TooMuchRequested). Nothing was traded.");
  });
});

describe("price refusals promise only what holds (B:L-12)", () => {
  it("says adding waits for the price, without claiming every close works", () => {
    const stale = friendlyError(accountError("StalePrice", ["0x0000000000000000000000000000000000000001"]), { symbol: "NVDA" });
    expect(stale).toBe("NVDA price is too old to add leverage. Try again when it updates.");
    expect(friendlyError(accountError("PricePaused"), { symbol: "NVDA" })).toBe("NVDA price is paused by its issuer. Try again when it's back.");
    expect(friendlyError(accountError("OracleUnavailable"), {})).toBe("Price unavailable. Try again later.");
    for (const m of [stale, friendlyError(accountError("PricePaused"), {}), friendlyError(accountError("OracleUnavailable"), {})]) {
      expect(m).not.toMatch(/always works|still works/);
    }
  });
});

describe("moves (B:L-23, 10-19:SIG-3)", () => {
  it("says when Morpho hasn't the USDG to fund a move", () => {
    const e = reverted(encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }], errorName: "Error", args: ["transfer reverted"] }));
    expect(friendlyError(e, { symbol: "NVDA", move: true })).toBe("Not enough USDG in Morpho to move this now. Try later.");
  });

  it("asks for fresh signatures when a v8 move finds its permission missing", () => {
    const e = reverted(encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }], errorName: "Error", args: ["unauthorized"] }));
    expect(friendlyError(e, { symbol: "NVDA", move: true })).toBe("Signatures already used. Sign again.");
  });
});

describe("v11 refusals (2026-10-29 S-12, S-14)", () => {
  it("says why a chunk order on a stock market is refused once the holiday calendar has run out", () => {
    expect(friendlyError(accountError("SessionClosed"), { symbol: "NVDA", chunks: true })).toBe(
      "Chunk orders here are paused until skate9 sets the next holiday calendar. Trade now instead.",
    );
    // A keeper fill's refusal keeps its words.
    expect(friendlyError(accountError("SessionClosed"), { symbol: "NVDA" })).toBe("Market is closed. Fills resume when it opens.");
  });

  it("names BadMarket", () => {
    expect(friendlyError(accountError("BadMarket"), {})).toBe("This market can't be listed.");
  });
});

describe("moves between markets (v12)", () => {
  const move = (name: string, args?: readonly unknown[]) => friendlyError(accountError(name, args), { symbol: "NVDA", move: true });

  it("decodes the move's refusals into short words, saying nothing moved", () => {
    expect(move("LtvTooHigh")).toBe("Would land too high there. Nothing moved.");
    expect(move("TooLittleReceived", [1n, 2n])).toBe("Sale filled below your limit. Nothing moved.");
    expect(move("MarketMismatch")).toBe("Those markets don't match. Nothing moved.");
    expect(move("NotDelegated")).toBe("Move refused. Nothing moved.");
    expect(move("MarketNotListed")).toBe("That market isn't open to moves.");
    expect(move("FeeAboveMax", [100n, 10n])).toBe("skate9's fee went up. Check the new preview.");
    expect(move("NotAuthorized")).toBe("Signatures already used. Sign again.");
    expect(move("RevokeFailed")).toBe("Permission wasn't handed back. Nothing moved.");
  });

  it("a sale too far under the oracle points to the wallet", async () => {
    const { PriceDeviationError } = await import("@skate/sdk");
    const e = Object.create(PriceDeviationError.prototype) as Error;
    expect(friendlyError(e, { symbol: "NVDA", move: true })).toBe("Pool price is too far from the oracle. Pay down from your wallet, or wait.");
  });
});

describe("quotes say what the pool can fill, never the revert", () => {
  const quoter = "0x0000000000000000000000000000000000000002";
  const pool = { currency0: quoter, currency1: quoter, fee: 0, tickSpacing: 1, hooks: quoter } as const;
  const params = { poolKey: pool, zeroForOne: true, exactAmount: 1n, hookData: "0x" } as const;
  /** A quote as simulateContract throws it: the revert inside the call's execution error. */
  const quoteError = (data: Hex | undefined, cause?: BaseError) =>
    new ContractFunctionExecutionError(
      cause ?? new ContractFunctionRevertedError({ abi: v4QuoterAbi, data, functionName: "quoteExactOutputSingle" }),
      { abi: v4QuoterAbi, functionName: "quoteExactOutputSingle", args: [params], contractAddress: quoter },
    );
  const quoterErrors = parseAbi(["error UnexpectedRevertBytes(bytes revertData)", "error NotEnoughLiquidity(bytes32 poolId)"]);

  it("a size the pool can't fill (V4Quoter's UnexpectedRevertBytes, 0x6190b2b0)", () => {
    const data = encodeErrorResult({ abi: quoterErrors, errorName: "UnexpectedRevertBytes", args: ["0x7c9c6e8f"] });
    expect(data.startsWith("0x6190b2b0")).toBe(true);
    const e = quoteError(data);
    // What reached the form before.
    expect(e.shortMessage).toContain("0x6190b2b0");
    expect(friendlyError(e, { symbol: "MSTR" })).toBe("Pool can't fill this size. Try a smaller amount.");
    const short = encodeErrorResult({ abi: quoterErrors, errorName: "NotEnoughLiquidity", args: [`0x${"11".repeat(32)}`] });
    expect(friendlyError(quoteError(short))).toBe("Pool can't fill this size. Try a smaller amount.");
  });

  it("any other quote failure is a plain sentence too", () => {
    for (const e of [quoteError("0xdeadbeef"), quoteError(undefined), quoteError(undefined, new BaseError("something odd"))]) {
      const m = friendlyError(e);
      expect(m).toBe("Couldn't get a quote for this size. Try a smaller amount.");
      expect(m).not.toMatch(/0x|quoteExact|revert/i);
    }
  });

  it("a quote the network dropped still says so", () => {
    expect(friendlyError(quoteError(undefined, new HttpRequestError({ url: "https://rpc.example" })))).toBe("Network didn't respond. Try again.");
  });
});
