import { robinhoodTestnet } from "@skate/sdk";
import type { MarketRatesResponse } from "@skate/worker/client";
import { useQuery } from "@tanstack/react-query";
import type { RateInputs } from "./compare";
import { FUNDING_API_URL, FUNDING_FIXTURE } from "./env";
import { useNetwork } from "./skate";

async function fetchMarketRates(signal: AbortSignal): Promise<Record<string, RateInputs>> {
  const res = await fetch(`${FUNDING_API_URL}/v1/markets`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Markets feed returned HTTP ${res.status}`);
  const body = (await res.json()) as MarketRatesResponse;
  if (!body?.markets || body.chainId !== robinhoodTestnet.id) throw new Error("Markets feed returned an unexpected shape");
  return Object.fromEntries(
    Object.entries(body.markets).map(([symbol, r]) => [symbol, { ...r, borrowRatePerSecond: BigInt(r.borrowRatePerSecond) }]),
  );
}

/** The rates as a query: main.tsx starts it with the page, like the funding feed. */
export const marketRatesQuery = {
  queryKey: ["market-rates", FUNDING_API_URL] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchMarketRates(signal),
  staleTime: 15_000,
};

/** Only Robinhood Chain testnet has them (and never the dev fixture). */
export const marketRatesWanted = (chainId: number) => !FUNDING_FIXTURE && chainId === robinhoodTestnet.id;

/**
 * Testnet borrow rates from the worker's edge cache (at most a minute old), by market symbol: the same numbers the
 * snapshots read, in one fast request instead of three chained RPC calls. Only a head start for the headlines, until
 * the snapshots land; undefined off testnet, while loading, or without the worker.
 */
export function useMarketRates(): Record<string, RateInputs> | undefined {
  const { chainId } = useNetwork();
  const q = useQuery({ ...marketRatesQuery, enabled: marketRatesWanted(chainId), retry: 0 });
  return chainId === robinhoodTestnet.id ? q.data : undefined;
}
