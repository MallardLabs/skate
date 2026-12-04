/**
 * Pending transactions survive a reload through localStorage, which anything on this origin can write: each read is
 * shape-checked per wallet and chain, and a bad or stale entry is dropped instead of reaching the page
 * (2026-10-29 final F-08).
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { addPending, isLive, PENDING_MAX_AGE_MS, readPending, removePending, setLive } from "./pendingTx";

const stored = new Map<string, string>();
const g = globalThis as { localStorage?: unknown };
const before = g.localStorage;
g.localStorage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
};
afterEach(() => stored.clear());
afterAll(() => void (g.localStorage = before));

const CHAIN = 46630;
const ALICE = "0x1111111111111111111111111111111111111111" as const;
const BOB = "0x2222222222222222222222222222222222222222" as const;
const H1 = `0x${"a".repeat(64)}` as const;
const H2 = `0x${"b".repeat(64)}` as const;
const key = (chainId: number, user: string) => `skate9:pending:${chainId}:${user.toLowerCase()}`;

describe("pending transactions", () => {
  it("round-trips an entry, and forgets it once settled", () => {
    addPending({ chainId: CHAIN, user: ALICE, hash: H1, label: "Open 2× cbBTC", rest: false, at: 1_000 });
    expect(readPending(CHAIN, ALICE, 2_000)).toEqual([{ chainId: CHAIN, user: ALICE, hash: H1, label: "Open 2× cbBTC", at: 1_000, rest: false }]);
    removePending(CHAIN, ALICE, H1.toUpperCase().replace("0X", "0x"));
    expect(readPending(CHAIN, ALICE)).toEqual([]);
    expect(stored.size).toBe(0);
  });

  it("keeps each wallet and chain apart, whatever the address's case", () => {
    const now = Date.now();
    addPending({ chainId: CHAIN, user: ALICE, hash: H1, label: "Open 2× cbBTC", rest: false });
    addPending({ chainId: CHAIN, user: BOB, hash: H2, label: "Loop 5× mGLO", rest: true });
    addPending({ chainId: 1, user: ALICE, hash: H2, label: "Close cbBTC position", rest: false });
    expect(readPending(CHAIN, ALICE.toUpperCase().replace("0X", "0x"), now).map((x) => x.hash)).toEqual([H1]);
    expect(readPending(CHAIN, BOB, now).map((x) => [x.hash, x.rest])).toEqual([[H2, true]]);
    expect(readPending(1, ALICE, now).map((x) => x.hash)).toEqual([H2]);
    expect(readPending(2, ALICE, now)).toEqual([]);
  });

  it("drops an entry once it's too old to still be pending", () => {
    addPending({ chainId: CHAIN, user: ALICE, hash: H1, label: "Open 2× cbBTC", rest: false, at: 0 });
    addPending({ chainId: CHAIN, user: ALICE, hash: H2, label: "Open 3× cbBTC", rest: false, at: PENDING_MAX_AGE_MS });
    expect(readPending(CHAIN, ALICE, PENDING_MAX_AGE_MS + 1).map((x) => x.hash)).toEqual([H2]);
    // The dropped one is gone from storage too.
    expect(JSON.parse(stored.get(key(CHAIN, ALICE))!)).toHaveLength(1);
  });

  it("drops malformed entries and keeps the good ones", () => {
    const good = { chainId: CHAIN, user: ALICE, hash: H1, label: "Open 2× cbBTC", at: 1_000, rest: false };
    stored.set(
      key(CHAIN, ALICE),
      JSON.stringify([
        good,
        null,
        "0xabc",
        { ...good, hash: "javascript:alert(1)" },
        { ...good, hash: `0x${"a".repeat(63)}` },
        { ...good, label: 42 },
        { ...good, label: "x".repeat(200) },
        { ...good, at: "1000" },
        { ...good, at: 10_000_000 },
        { ...good, rest: "no" },
        { ...good, chainId: 1 },
        { ...good, user: BOB },
      ]),
    );
    expect(readPending(CHAIN, ALICE, 2_000)).toEqual([good]);
    expect(JSON.parse(stored.get(key(CHAIN, ALICE))!)).toEqual([good]);
  });

  it("drops a slot that isn't a list or isn't JSON", () => {
    stored.set(key(CHAIN, ALICE), "{not json");
    expect(readPending(CHAIN, ALICE)).toEqual([]);
    expect(stored.has(key(CHAIN, ALICE))).toBe(false);
    stored.set(key(CHAIN, ALICE), JSON.stringify({ hash: H1 }));
    expect(readPending(CHAIN, ALICE)).toEqual([]);
    expect(stored.has(key(CHAIN, ALICE))).toBe(false);
  });

  it("replaces an entry for the same hash rather than listing it twice", () => {
    addPending({ chainId: CHAIN, user: ALICE, hash: H1, label: "Open 2× cbBTC", rest: true });
    addPending({ chainId: CHAIN, user: ALICE, hash: H1, label: "Open 2× cbBTC", rest: false });
    expect(readPending(CHAIN, ALICE).map((x) => x.rest)).toEqual([false]);
  });

  it("tracks which hashes a view on the page is showing", () => {
    setLive(H1, true);
    expect(isLive(H1.toUpperCase().replace("0X", "0x"))).toBe(true);
    setLive(H1, false);
    expect(isLive(H1)).toBe(false);
  });
});
