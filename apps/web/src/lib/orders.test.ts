/**
 * A live chunk order on an account from an older skate9 version stays in the island at a release (2026-10-29 S-17):
 * the keeper stops filling it, but its deposit stays reserved until it's cancelled or expires, so it shows as paused,
 * says why, and offers Cancel on that account.
 */
import { accountAbiFor, cancelOrderTx, deployments, getMarket, holdersOf } from "@skate/sdk";
import { decodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { orderSub } from "../components/island/ChunkIsland";
import { endedHow, LEGACY_ORDER_WHY, legacyIsland, readLegacyOrders } from "./orders";

const d = deployments[46630]!;
const nvda = getMarket(d, "NVDA");
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const refs = holdersOf(d, owner);
const v9 = refs.find((r) => r.role === "previous")!;

/** A chain where only the v9 account is deployed, with one order 3 of 10 chunks in. */
function chain() {
  const read: { address: string; version?: number }[] = [];
  const order = {
    market: nvda.params,
    loanLeft: 700n * 10n ** 6n,
    borrowLeft: 1_400n * 10n ** 6n,
    chunksLeft: 7,
    chunksTotal: 10,
    maxOracleDeviationBps: 60,
    minInterval: 50,
    lastFill: 1_790_000_000,
    deadline: 1_790_259_200,
    maxLtv: 600_000_000_000_000_000n,
    feeBps: 10,
    collateralAfter: 10n ** 19n,
    guard: 1,
  };
  return {
    read,
    client: {
      getCode: async ({ address }: { address: Address }) => (address === v9.address ? "0x01" : "0x"),
      readContract: async ({ address, abi }: { address: Address; abi: unknown }) => {
        read.push({ address, version: abi === accountAbiFor(9) ? 9 : undefined });
        return [[nvda.id], [order]];
      },
    },
  };
}

describe("older accounts' live orders (2026-10-29 S-17)", () => {
  it("reads them with each account's own version, and shows them paused with why and Cancel", async () => {
    const { client, read } = chain();
    const held = await readLegacyOrders(client as never, d, owner);
    expect(held).toHaveLength(1);
    expect(held[0]!.account).toBe(v9.address);
    expect(read).toEqual([{ address: v9.address, version: 9 }]);

    const [o] = legacyIsland(held);
    expect(o).toMatchObject({ account: v9.address, legacy: true, status: "paused", why: LEGACY_ORDER_WHY, filled: 3, total: 10 });
    // Cancel goes to that account (cancelOrder has one selector on every version with orders).
    const tx = cancelOrderTx(o!.account, o!.market);
    expect(tx.to).toBe(v9.address);
    expect(decodeFunctionData({ abi: accountAbiFor(9), data: tx.data }).functionName).toBe("cancelOrder");
  });

  it("leaves out the current account, the wallet, and accounts too old for orders, and survives a failed read", async () => {
    const { client } = chain();
    const failing = { ...client, readContract: async () => Promise.reject(new Error("HTTP request failed")) };
    expect(await readLegacyOrders(failing as never, d, owner)).toEqual([]);
    const asked: string[] = [];
    await readLegacyOrders({ ...client, getCode: async ({ address }: { address: Address }) => (asked.push(address), "0x") } as never, d, owner);
    const expected = refs.filter((r) => (r.role === "previous" || r.role === "older") && r.version! >= 7).map((r) => r.address);
    expect(asked).toEqual(expected);
    expect(asked).not.toContain(refs.find((r) => r.role === "current")!.address);
  });
});

describe("an order that left the live list (2026-10-29 S-02)", () => {
  const ended = (chunksLeft: bigint, refunded: bigint) => ({
    getBlockNumber: async () => 1_000n,
    getLogs: async () => [{ args: { id: nvda.id, chunksLeft, refunded } }],
  });

  it("reads a pool change's or a delisting's end as stopped, with the deposit that came back", async () => {
    expect(await endedHow(ended(7n, 200n * 10n ** 6n) as never, v9.address, nvda.id)).toEqual({ how: "stopped", refunded: 200 });
    expect(await endedHow(ended(0n, 0n) as never, v9.address, nvda.id)).toEqual({ how: "done", refunded: null });
    const [o] = legacyIsland(await readLegacyOrders(chain().client as never, d, owner));
    expect(orderSub({ ...o!, status: "stopped", refunded: 200 }, 0)).toBe("Stopped at 3 of 10, $200.00 returned");
    expect(orderSub({ ...o!, status: "stopped", refunded: null }, 0)).toBe("Stopped at 3 of 10");
  });
});
