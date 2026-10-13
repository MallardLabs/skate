import { useMemo, useSyncExternalStore } from "react";
import type { Connector } from "wagmi";
import { useConnect } from "wagmi";
import { WALLETCONNECT_PROJECT_ID } from "./env";
import { armSdkWallets } from "./wagmi";

/* ---------- Drawer open state (one drawer for the whole app) ---------- */

let isOpen = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const openConnect = () => {
  // WalletConnect and Coinbase may load from here on (lib/wagmi.ts).
  armSdkWallets();
  isOpen = true;
  emit();
};
export const closeConnect = () => {
  isOpen = false;
  emit();
};

export function useConnectOpen(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => isOpen,
    () => false,
  );
}

/* ---------- Wallet list ---------- */

export interface WalletEntry {
  id: string;
  name: string;
  icon?: string;
  /** Detected in this browser (EIP-6963 or an installed extension). */
  installed: boolean;
  /** Where to get it when it isn't installed. */
  downloadUrl?: string;
  connector: Connector;
  /** WalletConnect: show a QR code. */
  qr?: boolean;
}

/** What RainbowKit's connectorsForWallets attaches to each connector. */
interface RkDetails {
  id: string;
  name: string;
  iconUrl?: string | (() => Promise<string>);
  installed?: boolean;
  downloadUrls?: Record<string, string | undefined>;
  isWalletConnectModalConnector?: boolean;
}
const rk = (c: Connector) => (c as Connector & { rkDetails?: RkDetails }).rkDetails;

/** Bundled icons (public/wallets), so rows paint immediately instead of waiting on RainbowKit's async icon chunks. */
const ICONS: Record<string, string> = {
  metaMask: "/wallets/metaMask.svg",
  "io.metamask": "/wallets/metaMask.svg",
  rabby: "/wallets/rabby.svg",
  "io.rabby": "/wallets/rabby.svg",
  coinbase: "/wallets/coinbase.svg",
  "com.coinbase.wallet": "/wallets/coinbase.svg",
  rainbow: "/wallets/rainbow.svg",
  "me.rainbow": "/wallets/rainbow.svg",
  walletConnect: "/wallets/walletConnect.svg",
  trust: "/wallets/trust.svg",
  "com.trustwallet.app": "/wallets/trust.svg",
  phantom: "/wallets/phantom.svg",
  "app.phantom": "/wallets/phantom.svg",
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Wallets grouped for the drawer: "Detected" (EIP-6963 announcements and installed extensions, dev wallets first)
 * and "More wallets" (connect via QR or SDK, or a download link). Deduped by name so MetaMask doesn't appear twice.
 */
export function useWalletList() {
  const { connectors } = useConnect();
  return useMemo(() => {
    const detected: WalletEntry[] = [];
    const more: WalletEntry[] = [];
    const seen = new Set<string>();
    const add = (list: WalletEntry[], e: WalletEntry) => {
      const key = norm(e.name);
      if (seen.has(key)) return;
      seen.add(key);
      list.push(e);
    };
    // The wallet's own id first: RainbowKit runs some wallets (e.g. MetaMask without the extension) over a
    // WalletConnect connector, whose id would otherwise pick the WalletConnect icon.
    const icon = (c: Connector, d?: RkDetails) =>
      (d && ICONS[d.id]) ?? ICONS[c.id] ?? c.icon ?? (d && typeof d.iconUrl === "string" ? d.iconUrl : undefined);

    // Dev wallets and EIP-6963 announcements first: they're what this browser actually has.
    for (const c of connectors) {
      const d = rk(c);
      if (d && (d.id === "dev-key" || d.id === "anvil-dev")) add(detected, { id: c.uid, name: d.name, icon: icon(c, d), installed: true, connector: c });
    }
    for (const c of connectors) {
      if (!rk(c) && c.type === "injected") add(detected, { id: c.uid, name: c.name, icon: icon(c), installed: true, connector: c });
    }
    for (const c of connectors) {
      const d = rk(c);
      if (!d || d.isWalletConnectModalConnector || d.id === "dev-key" || d.id === "anvil-dev") continue;
      if (d.id === "injected") {
        // The generic browser wallet only when nothing announced itself (old extensions without EIP-6963).
        if (detected.length === 0 && typeof window !== "undefined" && "ethereum" in window)
          add(detected, { id: c.uid, name: "Browser wallet", icon: icon(c, d), installed: true, connector: c });
        continue;
      }
      const viaWalletConnect = c.id === "walletConnect";
      // Only browser extensions count as detected; SDK wallets (Coinbase) and WalletConnect go under "More wallets".
      if (d.installed === true && c.type === "injected") add(detected, { id: c.uid, name: d.name, icon: icon(c, d), installed: true, connector: c });
      else if (d.installed === false || (viaWalletConnect && !WALLETCONNECT_PROJECT_ID)) {
        const u = d.downloadUrls;
        add(more, {
          id: c.uid,
          name: d.name,
          icon: icon(c, d),
          installed: false,
          downloadUrl: u?.browserExtension ?? u?.chrome ?? u?.download ?? u?.qrCode ?? u?.desktop,
          connector: c,
        });
      } else add(more, { id: c.uid, name: d.name, icon: icon(c, d), installed: true, connector: c, qr: viaWalletConnect });
    }
    // Connectable before "Get" links.
    more.sort((a, b) => Number(b.installed) - Number(a.installed));
    return { detected, more };
  }, [connectors]);
}

/** Short, plain reason a connection didn't happen. */
export function connectError(e: unknown): string {
  const text = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e).toLowerCase();
  if (text.includes("rejected") || text.includes("denied") || text.includes("cancel")) return "Declined in wallet.";
  if (text.includes("already pending") || text.includes("already processing")) return "Check your wallet. A request is already open.";
  if (text.includes("not found") || text.includes("not installed")) return "Wallet not found.";
  return "Something went wrong. Try again.";
}
