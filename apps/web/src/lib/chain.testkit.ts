/**
 * A fake read-only client for the SDK's snapshot and position reads: every market healthy at about $180, with a way
 * to make one market's oracle revert (no price) or its Morpho read fail (an RPC error, the whole snapshot fails).
 * Nothing is sent.
 */
import { deployments, type SkateDeployment } from "@skate/sdk";
import type { Address, PublicClient } from "viem";

export const d: SkateDeployment = deployments[46630]!;
export const NOW = 1_790_000_000n;

export interface ChainFaults {
  /** Markets (by symbol) whose oracle's price() reverts. */
  oracleReverts?: string[];
  /** Markets whose Morpho market() read fails the way a flaky RPC does. */
  rpcFails?: string[];
  /** Answers by function name that win over the defaults (a value, or a function that may throw). */
  answers?: Record<string, unknown>;
}

const bySymbol = (match: (m: SkateDeployment["markets"][number]) => boolean) => d.markets.find(match)?.symbol;

export function fakeChain(f: ChainFaults = {}) {
  const reads: string[] = [];
  const client = {
    chain: { id: 46630 },
    getBlock: async () => ({ number: 1n, timestamp: NOW }),
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      reads.push(functionName);
      const own = f.answers?.[functionName];
      if (own !== undefined) return typeof own === "function" ? (own as (a: unknown) => unknown)({ address, args }) : own;
      switch (functionName) {
        case "market": {
          const sym = bySymbol((m) => m.id === args?.[0]);
          if (sym && f.rpcFails?.includes(sym)) throw new Error("HTTP request failed. Status: 503");
          return [10_000_000n * 10n ** 6n, 10n ** 19n, 5_000_000n * 10n ** 6n, 5n * 10n ** 18n, NOW, 0n];
        }
        case "price": {
          const sym = bySymbol((m) => m.params.oracle.toLowerCase() === address.toLowerCase());
          if (sym && f.oracleReverts?.includes(sym)) throw new Error("execution reverted");
          return 180n * 10n ** 36n * 10n ** 6n / 10n ** 18n;
        }
        case "latestRoundData":
          return [1n, 180n * 10n ** 8n, NOW - 60n, NOW - 60n, 1n];
        case "extsload":
          return `0x${(2n ** 96n / 10n ** 5n).toString(16).padStart(64, "0")}`;
        case "feeBps":
          return 10;
        case "marketConfig":
          return [true, 10, 0, 0, true];
        case "trimmerFor": {
          const oracle = (args?.[0] as { oracle?: string } | undefined)?.oracle?.toLowerCase();
          return d.markets.find((m) => m.params.oracle.toLowerCase() === oracle)?.preLiquidation ?? "0x0000000000000000000000000000000000000000";
        }
        case "preLiquidationParams":
          return { preLltv: 6n * 10n ** 17n, preLCF1: 5n * 10n ** 16n, preLCF2: 2n * 10n ** 17n, preLIF1: 101n * 10n ** 16n, preLIF2: 102n * 10n ** 16n };
        case "checkOpen":
          return 300;
        case "guardOf":
          return { maxAge: [360_000, 0, 93_600, 0], maxPremiumBps: 300, minChunk: 100_000_000n, poolId: `0x${"11".repeat(32)}`, session: false, pauseProbe: false };
        case "borrowRateView":
          return 1_000_000_000n;
        default:
          throw new Error(`unexpected read ${functionName}`);
      }
    },
  };
  return { client: client as unknown as PublicClient, reads };
}
