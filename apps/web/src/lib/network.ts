import { useSyncExternalStore } from "react";

/**
 * Which network the app shows. Testnet is the full app; mainnet is a read-only view of the Thesis curation vault and
 * its markets (skate9 has no contracts there yet). Remembered per browser.
 */
export type ViewNetwork = "testnet" | "mainnet";

const KEY = "skate9:network";
const subs = new Set<() => void>();

function read(): ViewNetwork {
  try {
    return localStorage.getItem(KEY) === "mainnet" ? "mainnet" : "testnet";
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
