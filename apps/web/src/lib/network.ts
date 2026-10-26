import { useSyncExternalStore } from "react";
import { fallback, http, type Chain, type HttpTransportConfig } from "viem";

/**
 * Which network the app shows. Robinhood Chain testnet and Base Sepolia (a mirror of Base mainnet's stock markets) are
 * the full app; mainnet is a read-only view of a curation vault and its markets on Robinhood Chain (skate9 has no
 * contracts there yet). Remembered per browser.
 */
export type ViewNetwork = "testnet" | "base" | "mainnet";

export const VIEW_NETWORKS: readonly ViewNetwork[] = ["testnet", "base", "mainnet"];

const KEY = "skate9:network";
const subs = new Set<() => void>();

function read(): ViewNetwork {
  try {
    const v = localStorage.getItem(KEY);
    return VIEW_NETWORKS.includes(v as ViewNetwork) ? (v as ViewNetwork) : "testnet";
  } catch {
    return "testnet";
  }
}

let current = read();

export function setViewNetwork(n: ViewNetwork) {
  current = n;
  try {
    localStorage.setItem(KEY, n);
  } catch {
    // Private windows: the choice lasts for this page only.
  }
  for (const f of subs) f();
}

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

export function useViewNetwork(): ViewNetwork {
  return useSyncExternalStore(subscribe, () => current, () => "testnet");
}

/* ---------- RPC per chain (this browser only) ---------- */

const rpcKey = (chainId: number) => `skate9:rpc:${chainId}`;

/** An RPC URL the app will use: https, or plain http to this machine (a local node). */
export function isRpcUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

/** The RPC this browser set for a chain, or null. */
export function customRpc(chainId: number): string | null {
  try {
    const v = localStorage.getItem(rpcKey(chainId));
    return v && isRpcUrl(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Saves this browser's RPC for a chain, or clears it with null. Throws on a URL isRpcUrl refuses; false when the
 * browser won't store it. Clients are built at load, so reload after.
 */
export function setCustomRpc(chainId: number, url: string | null): boolean {
  if (url !== null && !isRpcUrl(url)) throw new Error("Not an https URL");
  try {
    if (url === null) localStorage.removeItem(rpcKey(chainId));
    else localStorage.setItem(rpcKey(chainId), url);
    return true;
  } catch {
    return false;
  }
}

/**
 * How the app reaches a chain: this browser's RPC first, then the build's (VITE_ROBINHOOD_RPC_URL), then the chain's
 * own, each taking over when the one before fails.
 */
export function rpcTransport(chain: Chain, buildUrl?: string, config?: HttpTransportConfig) {
  const urls = [customRpc(chain.id), buildUrl, ...chain.rpcUrls.default.http].filter((u): u is string => !!u);
  return fallback([...new Set(urls)].map((u) => http(u, config)));
}
