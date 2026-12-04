/**
 * Activity's log scans and the oracle prices P&L and Activity read at past blocks are kept in localStorage, so a reload
 * asks the RPC only for what's new. Anything on this origin can write there: a price comes back only as a whole
 * number, and a blocked store costs a read, never the page (2026-10-29 final F-08).
 */
import { QueryClient } from "@tanstack/react-query";
import type { PublicClient } from "viem";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { nvda } from "../components/trade/world.testkit";
import { scanStore } from "./activity";
import { pricesAt, storedPrice } from "./pnl";

const stored = new Map<string, string>();
const g = globalThis as { localStorage?: unknown };
const before = g.localStorage;
const working = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
};
g.localStorage = working;
afterEach(() => {
  stored.clear();
  g.localStorage = working;
});
afterAll(() => void (g.localStorage = before));

const blocked = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

/** A client that fails any read: what's stored must be enough. */
const noReads = new Proxy({}, { get: () => () => Promise.reject(new Error("unexpected read")) }) as unknown as PublicClient;
const deployment = { deployedAtBlock: 1 } as never;

describe("the scan store", () => {
  it("keeps scans under its own prefix", () => {
    scanStore.set("46630:k", "v");
    expect(stored.get("skate9:logs:46630:k")).toBe("v");
    expect(scanStore.get("46630:k")).toBe("v");
    scanStore.remove("46630:k");
    expect(stored.size).toBe(0);
  });

  it("reads nothing from blocked storage, and doesn't throw", () => {
    g.localStorage = blocked;
    expect(scanStore.get("k")).toBeNull();
    expect(() => scanStore.set("k", "v")).not.toThrow();
    expect(() => scanStore.remove("k")).not.toThrow();
  });
});

describe("stored oracle prices", () => {
  it.each([
    ["a whole number", "123456789", 123456789n],
    ["a negative number", "-5", undefined],
    ["a decimal", "1.5", undefined],
    ["JSON", '{"p":1}', undefined],
  ])("hands back %s as %s", (_, raw, want) => {
    stored.set("skate9:price:k", raw);
    expect(storedPrice("k")).toBe(want);
  });

  it("prices a block from storage without a read", async () => {
    stored.set(`skate9:price:46630:${nvda.id.toLowerCase()}:900`, "4200");
    const got = await pricesAt(new QueryClient(), noReads, deployment, 46630, nvda, [900n]);
    expect([...got]).toEqual([[900n, 4200n]]);
  });

  it("reads a block whose stored price is bad, and leaves it unpriced when that fails", async () => {
    stored.set(`skate9:price:46630:${nvda.id.toLowerCase()}:900`, "nope");
    const got = await pricesAt(new QueryClient(), noReads, deployment, 46630, nvda, [900n]);
    expect(got.size).toBe(0);
  });
});
