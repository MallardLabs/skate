/**
 * readMarketSnapshot during an RPC outage (A:H662): a failed read must not leave sibling reads retrying behind a
 * rejected snapshot, where the caller's own retry would start a second round on top of them.
 */
import { describe, expect, it } from "vitest";
import { getDeployment, getMarket } from "../src/deployments";
import { readMarketSnapshot } from "../src/reads";
import { stubClient } from "./stubClient";

const d = getDeployment(46630);
const nvda = getMarket(d, "NVDA");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("snapshot reads in an outage", () => {
  it("starts nothing else when the block can't be read", async () => {
    const { client, calls } = stubClient({
      getBlock: () => {
        throw new Error("rpc down");
      },
    });
    await expect(readMarketSnapshot(client, d, nvda)).rejects.toThrow(/rpc down/);
    await wait(20);
    expect(calls.map((c) => c.functionName)).toEqual(["getBlock"]);
  });

  it("settles every sibling read before rejecting", async () => {
    let inFlight = 0;
    // A sibling that's slow to answer, as one retrying behind a flaky transport would be.
    const slow = (value: unknown) => async () => {
      inFlight++;
      await wait(50);
      inFlight--;
      return value;
    };
    const { client } = stubClient({
      market: () => {
        throw new Error("rpc down");
      },
      price: slow(180n * 10n ** 18n),
      latestRoundData: slow([1n, 180n * 10n ** 8n, 1_790_000_000n, 1_790_000_000n, 1n]),
      feeBps: slow(10),
    });
    let inFlightAtReject = -1;
    await readMarketSnapshot(client, d, nvda).catch(() => {
      inFlightAtReject = inFlight;
    });
    expect(inFlightAtReject).toBe(0);
  });

  it("keeps a snapshot when only an optional read fails", async () => {
    const { client } = stubClient({
      guardOf: () => {
        throw new Error("rpc down");
      },
    });
    const snap = await readMarketSnapshot(client, d, nvda);
    expect(snap.guard).toBeNull();
    expect(snap.tradeFeeBps).toBe(10);
  });
});
