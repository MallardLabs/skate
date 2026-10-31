/**
 * The factory's open check names what it answers: a pool too far under the oracle is "pool" and any other refusal
 * "refused", each a definite answer from the chain; "unknown" is left for a read that failed without a revert
 * (2026-10-29 final F-10; the follow-up review's N-4). Planning shuts adds on each, with its own short reason.
 */
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, HttpRequestError, type BaseError, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { accountFactoryAbi } from "../src/abis";
import { getDeployment, getMarket } from "../src/deployments";
import { planIncrease } from "../src/plan";
import { readMarketSnapshot, type MarketSnapshot } from "../src/reads";
import { StalePriceError, type Quoter } from "../src/swap";
import { stubClient } from "./stubClient";

const d = getDeployment(46630);
const nvda = getMarket(d, "NVDA");

/** checkOpen reverting with `data` (none: a revert with nothing in it), as viem reports it. */
const revertWith = (data?: Hex) => () => {
  throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: accountFactoryAbi, functionName: "checkOpen", data }) as BaseError, {
    abi: accountFactoryAbi,
    functionName: "checkOpen",
    args: [nvda.params],
  });
};
const named = (errorName: string) => revertWith(encodeErrorResult({ abi: accountFactoryAbi, errorName } as never));
const down = () => {
  throw new HttpRequestError({ url: "https://rpc.example", details: "fetch failed" });
};
const check = async (checkOpen: unknown) => (await readMarketSnapshot(stubClient({ checkOpen }).client, d, nvda)).openCheck;
const quoter: Quoter = { quote: async () => 1n, quoteIn: async () => 1n };

describe("the open check's answers (N-4)", () => {
  it("names a pool far under the oracle", async () => {
    expect(await check(named("PoolBelowOracle"))).toBe("pool");
  });

  it("calls any other refusal with something in it refused, not unknown", async () => {
    expect(await check(named("OracleUnavailable"))).toBe("refused");
    expect(await check(revertWith("0xdeadbeef"))).toBe("refused");
  });

  it("keeps unknown for a read that failed without a revert", async () => {
    expect(await check(down)).toBe("unknown");
    expect(await check(revertWith())).toBe("unknown");
  });

  it("shuts adds on each, with its own reason", async () => {
    const add = async (checkOpen: unknown) => {
      const snap = (await readMarketSnapshot(stubClient({ checkOpen }).client, d, nvda)) as MarketSnapshot;
      const position = { collateral: 0n, debt: 0n, borrowShares: 0n };
      return planIncrease({ snap, position, addLoan: 10n ** 9n, targetLeverage: 2, quoter, maxStalenessSeconds: 10 ** 9 }).catch((e: unknown) => e);
    };
    const pool = await add(named("PoolBelowOracle"));
    expect(pool).toBeInstanceOf(StalePriceError);
    expect((pool as StalePriceError).reason).toBe("pool");
    expect((pool as Error).message).toBe("NVDA's pool is far under its price. Adding leverage resumes when it catches up.");
    const refused = await add(named("OracleUnavailable"));
    expect((refused as StalePriceError).reason).toBe("refused");
    expect((refused as Error).message).toBe("NVDA isn't taking new money right now. Try again later.");
  });
});
