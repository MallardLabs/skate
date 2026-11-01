/**
 * useKeeperGate holds chunk orders when what decides them couldn't be read: a calendarEnd read that fails holds them
 * on a session market as "failed" (2026-10-29 final R-5), and a market whose guard couldn't be read holds them as
 * "guard" (F-06). The pure chunksHeld is tested in hours.test.ts; this drives the hooks themselves, through the
 * factory read's own query.
 */
import type { MarketSnapshot } from "@skate/sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { useKeeperGate } from "./skate";

const chain = vi.hoisted(() => ({ calendarEnd: async (): Promise<bigint> => 0n, asked: [] as string[] }));

// A disconnected wallet on Robinhood Chain testnet (account v10, which has a calendar end), reading through `chain`.
vi.mock("wagmi", async (actual) => ({
  ...(await actual<typeof import("wagmi")>()),
  useAccount: () => ({ chainId: undefined, isConnected: false, address: undefined }),
  usePublicClient: () => ({
    readContract: async ({ functionName }: { functionName: string }) => {
      chain.asked.push(functionName);
      if (functionName === "calendarEnd") return chain.calendarEnd();
      throw new Error(`unexpected read ${functionName}`);
    },
  }),
}));

type Snap = Pick<MarketSnapshot, "guard" | "guardUnknown">;
const sessionGuard = { session: true } as NonNullable<MarketSnapshot["guard"]>;

function Probe({ snap }: { snap: Snap }) {
  return <>{String(useKeeperGate(snap).held)}</>;
}

/**
 * The gate's `held` on `snap`, before and after the factory's calendarEnd read has run (its own query, no retries). The
 * second render reads what the query holds: without retryOnMount off, a server render reports a failed query as about
 * to fetch again (pending), not failed.
 */
async function held(snap: Snap) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(Probe, { snap })));
  const before = render();
  // A server render doesn't fetch: run the query it built, with the hook's own read.
  const q = qc.getQueryCache().find({ queryKey: ["skate", 46630, "calendarEnd"] });
  expect(q).toBeDefined();
  await q!.fetch().catch(() => {});
  return { before, after: render(), state: q!.state.status };
}

describe("the keeper gate holds chunks on what it couldn't read (2026-10-29 final R-5, F-06)", () => {
  it("holds a session market's chunks as 'failed' when the calendarEnd read rejects", async () => {
    chain.asked = [];
    chain.calendarEnd = async () => Promise.reject(new Error("HTTP request failed. Status: 503"));
    const r = await held({ guard: sessionGuard, guardUnknown: false });
    expect(chain.asked).toEqual(["calendarEnd"]);
    expect(r.state).toBe("error");
    expect(r.before).toBe("unread");
    expect(r.after).toBe("failed");
  });

  it("offers them once the calendar reads far enough ahead", async () => {
    chain.calendarEnd = async () => 4_000_000_000n;
    expect((await held({ guard: sessionGuard, guardUnknown: false })).after).toBe("null");
  });

  it("holds them as 'guard' on a snapshot whose guard couldn't be read, calendar read fine", async () => {
    chain.calendarEnd = async () => 4_000_000_000n;
    const r = await held({ guard: null, guardUnknown: true });
    expect(r.before).toBe("guard");
    expect(r.after).toBe("guard");
  });
});
