import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { FUNDING_API_URL, FUNDING_FIXTURE } from "./env";

/** The worker's GET /v1/yields (apps/worker/src/types.ts): native yields of yield-bearing collateral, by market symbol. */
interface YieldsResponse {
  updatedAt: number;
  assets: Record<string, { apy: number; source: "mainnet-feed-30d" | "mainnet-vault-rate" | "mainnet-feed-rounds" | "issuer-api" | "fallback"; asOf: number }>;
}

/**
 * Native yields when the worker can't be reached: Spark's savings rate (2026-10-19) and syrupUSDG's 30 days
 * (docs/rates.md); sUSDe's 30 days from DefiLlama (2026-12-04). mGLO's is an estimate, above the 5.5% its mainnet
 * Morpho market charges to borrow against it (docs/rates.md), until the worker reports one.
 */
const FALLBACK_YIELDS: Record<string, number> = { spUSDG: 0.038, syrupUSDG: 0.05, sUSDe: 0.051, mGLO: 0.065 };
const fallbackYield = (symbol: string) => FALLBACK_YIELDS[symbol] ?? FALLBACK_YIELDS.spUSDG!;

async function fetchYields(signal: AbortSignal): Promise<YieldsResponse> {
  const res = await fetch(`${FUNDING_API_URL}/v1/yields`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Yields feed returned HTTP ${res.status}`);
  const body = (await res.json()) as YieldsResponse;
  if (!body || typeof body !== "object" || !body.assets) throw new Error("Yields feed returned an unexpected shape");
  return body;
}

export interface NativeYield {
  /** Yearly decimal. */
  apy: number;
  /** True when this is the stand-in rate rather than the live feed. */
  fallback: boolean;
  /** The stand-in only because the feed hasn't answered yet: headlines wait rather than quote it. */
  loading: boolean;
}

/**
 * Native yields of the yield-bearing markets' tokens, as a lookup by market symbol. A market falls back to
 * its fallbackYield while loading, without the worker, or when the worker has no rate for it, so Earn always has a number.
 */
export function useNativeYields(): (symbol: string) => NativeYield {
  const q = useQuery({
    queryKey: ["yields", FUNDING_API_URL],
    enabled: !FUNDING_FIXTURE,
    queryFn: ({ signal }) => fetchYields(signal),
    staleTime: 10 * 60_000,
    refetchInterval: 30 * 60_000,
    retry: 1,
  });
  const assets = q.data?.assets;
  return useCallback(
    (symbol: string) => {
      const row = assets?.[symbol];
      return row && Number.isFinite(row.apy) && row.apy >= 0 && row.apy < 1
        ? { apy: row.apy, fallback: row.source === "fallback", loading: false }
        : { apy: fallbackYield(symbol), fallback: true, loading: q.isLoading };
    },
    [assets, q.isLoading],
  );
}

export const useNativeYield = (symbol: string): NativeYield => useNativeYields()(symbol);
