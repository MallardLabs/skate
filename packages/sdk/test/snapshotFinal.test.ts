/**
 * What a market snapshot carries after the 2026-10-29 final review: an open check that couldn't be read is "unknown",
 * not empty (F-10); an unread guard says so (F-06); the fee schedule, so a keeper fill can size across a scheduled rise
 * (D-02); the chain's own "looks frozen" age (D-06); and reads that hold together though they're at the latest block,
 * not pinned to the one the snapshot is timed by, which a load-balanced RPC may not have yet (D-12, N-7).
 */
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  getAddress,
  HttpRequestError,
  RpcRequestError,
  type BaseError,
} from "viem";
import { describe, expect, it } from "vitest";
import { accountFactoryAbi } from "../src/abis";
import { getDeployment, getMarket } from "../src/deployments";
import { assertFreshPrice, planIncrease } from "../src/plan";
import { isPriced, readMarketSnapshot, type MarketSnapshot } from "../src/reads";
import { StalePriceError, type Quoter } from "../src/swap";
import { SNAPSHOT_DEFAULTS, stubClient } from "./stubClient";

const d = getDeployment(46630);
const nvda = getMarket(d, "NVDA");
const base = getDeployment(84532);
const nvdaC = getMarket(base, "NVDAc");

/** checkOpen reverting with the factory's `name` error, as viem reports it. */
const factoryRevert = (errorName: string, args: readonly unknown[] = []) => () => {
  const data = encodeErrorResult({ abi: accountFactoryAbi, errorName, args } as never);
  throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: accountFactoryAbi, functionName: "checkOpen", data }) as BaseError, {
    abi: accountFactoryAbi,
    functionName: "checkOpen",
    args: [nvda.params],
  });
};
const down = () => {
  throw new HttpRequestError({ url: "https://rpc.example", details: "fetch failed" });
};
const quoter: Quoter = { quote: async () => 1n, quoteIn: async () => 1n };

describe("the open check", () => {
  it("names the factory's refusals, and calls a failed read unknown", async () => {
    const at = async (checkOpen: unknown) => (await readMarketSnapshot(stubClient({ checkOpen }).client, d, nvda)).openCheck;
    expect(await at(300)).toBe("ok");
    expect(await at(factoryRevert("StalePrice", [getAddress("0x00000000000000000000000000000000000000f1")]))).toBe("stale");
    expect(await at(factoryRevert("PricePaused"))).toBe("paused");
    expect(await at(factoryRevert("MarketNotListed"))).toBe("unlisted");
    expect(await at(down)).toBe("unknown");
    // Its own state since the follow-up's N-4 (openCheckNamed.test.ts).
    expect(await at(factoryRevert("PoolBelowOracle"))).toBe("pool");
  });

  it("refuses to add leverage on an unknown check, whatever price age is allowed", async () => {
    const snap = await readMarketSnapshot(stubClient({ checkOpen: down }).client, d, nvda);
    const err = await planIncrease({ snap: snap as MarketSnapshot, position: { collateral: 0n, debt: 0n, borrowShares: 0n }, addLoan: 10n ** 9n, targetLeverage: 2, quoter, maxStalenessSeconds: 10 ** 9 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StalePriceError);
    expect((err as StalePriceError).reason).toBe("unknown");
    expect((err as Error).message).toBe("Couldn't check NVDA's price. Try again.");
  });
});

describe("the guard", () => {
  it("says when it couldn't be read, not just that there is none", async () => {
    const unread = await readMarketSnapshot(stubClient({ guardOf: down }).client, d, nvda);
    expect(unread.guard).toBeNull();
    expect(unread.guardUnknown).toBe(true);
    const read = await readMarketSnapshot(stubClient().client, d, nvda);
    expect(read.guard).not.toBeNull();
    expect(read.guardUnknown).toBe(false);
  });
});

describe("the fee schedule", () => {
  it("carries a scheduled fee change, and says when it couldn't be read", async () => {
    const from = 1_790_000_000 + 3 * 86_400;
    const snap = await readMarketSnapshot(stubClient({ marketConfig: [true, 10, 20, from, true] }).client, d, nvda);
    expect(snap.nextFeeBps).toBe(20);
    expect(snap.nextFeeFrom).toBe(from);
    const none = await readMarketSnapshot(stubClient().client, d, nvda);
    expect([none.nextFeeBps, none.nextFeeFrom]).toEqual([0, 0]);
    const unread = await readMarketSnapshot(stubClient({ marketConfig: down }).client, d, nvda);
    expect([unread.nextFeeBps, unread.nextFeeFrom]).toEqual([null, null]);
  });
});

describe("a frozen-looking price on each chain", () => {
  it("uses the snapshot's chain for the age past which a price looks frozen", async () => {
    const t = 1_790_000_000;
    const old = [1n, 180n * 10n ** 8n, BigInt(t - 7 * 3600), BigInt(t - 7 * 3600), 1n];
    const onBase = await readMarketSnapshot(stubClient({ latestRoundData: old, guardOf: down, checkOpen: down, quoteOf: { mid: 10n ** 30n, buySpread: 0n, sellSpread: 0n } }, BigInt(t), 84532).client, base, nvdaC);
    expect(onBase.feedStaleAfterS).toBe(6 * 3600);
    expect(onBase.priceStale).toBe(true);
    // Without a guard to ask, a refused increase names Base's age, not Robinhood Chain's 26 hours.
    const snap = { ...onBase, openCheck: null } as MarketSnapshot;
    const err = (() => {
      try {
        assertFreshPrice(snap);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(StalePriceError);
    expect((err as StalePriceError).maxSeconds).toBe(6 * 3600);
    const onRobinhood = await readMarketSnapshot(stubClient({ latestRoundData: old }, BigInt(t), 46630).client, d, nvda);
    expect(onRobinhood.feedStaleAfterS).toBe(26 * 3600);
    expect(onRobinhood.priceStale).toBe(false);
  });
});

describe("reads at the latest block, timed by the block read first", () => {
  /**
   * A load-balanced RPC whose getBlock came from a backend a block ahead of the one answering the reads: that one has
   * no header for the block yet, so it refuses any read pinned to it (2026-10-29 final review, N-7).
   */
  const behindTheHead = Object.fromEntries(
    Object.entries(SNAPSHOT_DEFAULTS).map(([name, value]) => [
      name,
      (a: { blockNumber?: bigint }) => {
        if (a.blockNumber !== undefined) throw new RpcRequestError({ url: "https://rpc.example", body: {}, error: { code: -32000, message: "header not found" } });
        return value;
      },
    ]),
  );

  it("still reads a snapshot when the RPC refuses reads pinned to the head it just served", async () => {
    const { client, calls } = stubClient(behindTheHead);
    const snap = await readMarketSnapshot(client, d, nvda);
    expect(isPriced(snap)).toBe(true);
    expect(snap.openCheck).toBe("ok");
    expect(snap.guardUnknown).toBe(false);
    expect([snap.nextFeeBps, snap.nextFeeFrom]).toEqual([0, 0]);
    for (const c of calls) expect(c.blockNumber, c.functionName).toBeUndefined();
  });

  it("reads a mirror deployment's quote after the block, at the latest", async () => {
    const { client, calls } = stubClient({ quoteOf: { mid: 10n ** 30n, buySpread: 0n, sellSpread: 0n } }, 1_790_000_000n, 84532);
    await readMarketSnapshot(client, base, nvdaC);
    const names = calls.map((c) => c.functionName);
    expect(names.indexOf("getBlock")).toBeLessThan(names.indexOf("quoteOf"));
    expect(calls.find((c) => c.functionName === "quoteOf")!.blockNumber).toBeUndefined();
  });

  it("accrues the totals to the later of the block's time and their own last update", async () => {
    const t = 1_790_000_000n;
    const stored = SNAPSHOT_DEFAULTS.market as bigint[];
    // The totals were read at a block 5 s after the one the snapshot is timed by: nothing more to accrue, never less.
    const ahead = await readMarketSnapshot(stubClient({ market: [...stored.slice(0, 4), t + 5n, 0n] }, t).client, d, nvda);
    expect(ahead.timestamp).toBe(t);
    expect(ahead.state.lastUpdate).toBe(t + 5n);
    expect(ahead.state.totalBorrowAssets).toBe(stored[2]);
    // Totals last touched before the block accrue up to it.
    const behind = await readMarketSnapshot(stubClient({ market: [...stored.slice(0, 4), t - 3_600n, 0n] }, t).client, d, nvda);
    expect(behind.state.lastUpdate).toBe(t);
    expect(behind.state.totalBorrowAssets).toBeGreaterThan(stored[2]!);
  });

  it("takes a feed round newer than the block as published at the block's time", async () => {
    const t = 1_790_000_000n;
    const newer = [1n, 180n * 10n ** 8n, t + 2n, t + 2n, 1n];
    const snap = await readMarketSnapshot(stubClient({ latestRoundData: newer }, t).client, d, nvda);
    expect(snap.priceUpdatedAt).toBe(Number(t));
    expect(snap.priceStale).toBe(false);
    // The same when only the oracle fails and the feed's time is all there is.
    const unpriced = await readMarketSnapshot(stubClient({ latestRoundData: newer, price: () => { throw new Error("execution reverted"); } }, t).client, d, nvda);
    expect(unpriced.priceUnavailable).toBe(true);
    expect(unpriced.priceUpdatedAt).toBe(Number(t));
  });
});
