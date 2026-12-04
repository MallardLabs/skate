/**
 * The island lists the testnet account's chunk orders and cancels them on the testnet. On the read-only Mainnet view it
 * isn't there at all, so that view never prompts the wallet (2026-10-29 final F-12).
 */
import { deployments, getMarket } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OLDER_UNREAD, type IslandOrder } from "../../lib/orders";

const view = vi.hoisted(() => ({ current: "testnet" as "testnet" | "base" | "mainnet" }));
vi.mock("../../lib/network", async (actual) => ({ ...(await actual<typeof import("../../lib/network")>()), useViewNetwork: () => view.current }));

const nvda = getMarket(deployments[46630]!, "NVDA");
const order: IslandOrder = {
  key: "a:nvda",
  market: nvda,
  status: "filling",
  filled: 3,
  total: 10,
  lev: 2,
  nextAt: null,
  doneAt: null,
  filledUsd: 300,
  totalUsd: 1_000,
  saving: null,
  account: getAddress("0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2"),
  why: null,
  legacy: false,
};
const shown = { orders: [order], unread: null as string | null };
vi.mock("../../lib/orders", async (actual) => ({
  ...(await actual<typeof import("../../lib/orders")>()),
  useOrders: () => ({ orders: shown.orders, dismiss: () => {}, refetch: async () => {}, unread: shown.unread }),
  useCancelOrder: () => ({ state: "idle", error: null, cancel: async () => {} }),
}));

// Transactions a reload left pending read the wallet and the chain: not what these tests are about.
vi.mock("./PendingTxs", () => ({ PendingTxs: () => null }));

const { ChunkIsland } = await import("./ChunkIsland");

afterEach(() => {
  view.current = "testnet";
  shown.orders = [order];
  shown.unread = null;
});

describe("the chunk island on each view (2026-10-29 final F-12)", () => {
  it("shows the testnet account's orders on the trading views", () => {
    for (const v of ["testnet", "base"] as const) {
      view.current = v;
      expect(renderToStaticMarkup(<ChunkIsland />), v).toContain("NVDA");
    }
  });

  it("isn't there on the read-only Mainnet view, so its Cancel can't prompt the wallet", () => {
    view.current = "mainnet";
    expect(renderToStaticMarkup(<ChunkIsland />)).toBe("");
  });

  it("says older accounts' orders couldn't be read, rather than showing nothing (2026-10-29 final F-10)", () => {
    shown.orders = [];
    shown.unread = OLDER_UNREAD;
    expect(renderToStaticMarkup(<ChunkIsland />)).toContain("check older orders.");
    shown.unread = null;
    expect(renderToStaticMarkup(<ChunkIsland />)).not.toContain("role=\"status\"");
  });
});
