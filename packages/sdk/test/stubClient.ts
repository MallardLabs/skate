/**
 * A fake PublicClient for readMarketSnapshot and the holder reads: it answers each read by function name, logs every
 * call, and lets a test override any answer (a value, or a function that may throw or wait).
 */
import type { Address, Hex, PublicClient } from "viem";

export type Answer = unknown | ((args: { address: Address; args?: readonly unknown[] }) => unknown);

export interface StubCall {
  functionName: string;
  address: Address;
  args?: readonly unknown[];
  /** The block a read asked for (undefined: latest). */
  blockNumber?: bigint;
}

/** Defaults for one healthy market: NVDA-like at about $180, a v8-shaped guard, no trims. */
export const SNAPSHOT_DEFAULTS: Record<string, Answer> = {
  market: [100_000_000n * 10n ** 6n, 100_000_000n * 10n ** 12n, 50_000_000n * 10n ** 6n, 50_000_000n * 10n ** 12n, 1_790_000_000n, 0n],
  price: 180n * 10n ** 18n,
  latestRoundData: [1n, 180n * 10n ** 8n, 1_790_000_000n, 1_790_000_000n, 1n],
  extsload: `0x${"00".repeat(32)}`,
  feeBps: 10,
  trimmerFor: "0x0000000000000000000000000000000000000000",
  checkOpen: 300,
  guardOf: { maxAge: [86_400, 0, 0, 0], maxPremiumBps: 300, minChunk: 1_000_000_000n, poolId: `0x${"00".repeat(32)}` },
  borrowRateView: 1_697_458_634n,
  // No fee change scheduled.
  marketConfig: [true, 10, 0, 0, true],
};

export function stubClient(answers: Record<string, Answer> = {}, block = 1_790_000_000n, chainId?: number) {
  const calls: StubCall[] = [];
  const all = { ...SNAPSHOT_DEFAULTS, ...answers };
  const answer = async (name: string, a: { address: Address; args?: readonly unknown[]; blockNumber?: bigint }) => {
    calls.push({ functionName: name, address: a.address, args: a.args, blockNumber: a.blockNumber });
    if (!(name in all)) throw new Error(`stub: no answer for ${name}`);
    const v = all[name];
    return typeof v === "function" ? await (v as (x: typeof a) => unknown)(a) : v;
  };
  const client = {
    ...(chainId !== undefined && { chain: { id: chainId } }),
    getBlock: async () => {
      calls.push({ functionName: "getBlock", address: "0x0000000000000000000000000000000000000000" });
      const v = all.getBlock;
      if (typeof v === "function") return await (v as () => unknown)();
      return { timestamp: block, number: 1n };
    },
    getCode: (a: { address: Address }) => answer("getCode", a) as Promise<Hex>,
    readContract: (a: { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => answer(a.functionName, a),
    multicall: async (m: { contracts: { address: Address; functionName: string; args?: readonly unknown[] }[] }) =>
      Promise.all(
        m.contracts.map((c) =>
          answer(c.functionName, c).then(
            (result) => ({ status: "success", result }),
            (error: unknown) => ({ status: "failure", error }),
          ),
        ),
      ),
  };
  return { client: client as unknown as PublicClient, calls };
}
