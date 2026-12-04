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

/** The network shown right now, outside React (main.tsx's first requests). */
export const viewNetwork = (): ViewNetwork => current;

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

/**
 * An RPC URL the app will use: https only. The page's CSP (public/_headers connect-src) refuses plain http, a local
 * node's included, so one saved here would only ever fail (2026-10-29 S-18).
 */
export function isRpcUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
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

/** Why saveCustomRpc didn't save: a URL isRpcUrl refuses, no answer, another chain's RPC, or no storage. */
export type RpcRefusal = "url" | "unreachable" | "chain" | "storage";

/**
 * setCustomRpc, once the URL answers eth_chainId with that chain: one meant for another network would read the wrong
 * chain everywhere (2026-10-24 #14, #21). Clearing (null) needs no check. Null when saved.
 */
export async function saveCustomRpc(chainId: number, url: string | null): Promise<RpcRefusal | null> {
  if (url !== null) {
    if (!isRpcUrl(url)) return "url";
    let id: number;
    try {
      id = Number(await http(url, { retryCount: 0, timeout: 8_000 })({}).request({ method: "eth_chainId" }));
    } catch {
      return "unreachable";
    }
    if (id !== chainId) return "chain";
  }
  return setCustomRpc(chainId, url) ? null : "storage";
}

/**
 * How the app reaches a chain: this browser's RPC first, then the build's (VITE_ROBINHOOD_RPC_URL), then the chain's
 * own, each taking over when the one before fails. What the browser's RPC answers is trusted like a wallet's own
 * network setting, for every wallet on this browser: the user chose it, saveCustomRpc checked its chain, and saving
 * reloads, so the page's caches (prices by block, the mainnet view) start over.
 */
export function rpcTransport(chain: Chain, buildUrl?: string, config?: HttpTransportConfig) {
  const urls = [customRpc(chain.id), buildUrl, ...chain.rpcUrls.default.http].filter((u): u is string => !!u);
  return fallback([...new Set(urls)].map((u) => http(u, config)));
}
