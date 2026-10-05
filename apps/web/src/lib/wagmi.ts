import { connectorsForWallets, type Wallet, type WalletList } from "@rainbow-me/rainbowkit";
import {
  coinbaseWallet,
  injectedWallet,
  metaMaskWallet,
  rabbyWallet,
  rainbowWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { localAnvil, robinhoodTestnet } from "@skate/sdk";
import type { Chain } from "viem";
import { createConfig, createConnector, http } from "wagmi";
import { mock } from "wagmi/connectors";
import { ANVIL_ACCOUNT, ENABLE_ANVIL, ROBINHOOD_RPC_URL, WALLETCONNECT_PROJECT_ID } from "./env";

/** Anvil first when enabled: the mock connector talks to chains[0]'s RPC. */
export const chains = (ENABLE_ANVIL ? [localAnvil, robinhoodTestnet] : [robinhoodTestnet]) as [Chain, ...Chain[]];

/** Chain used for reads while no wallet is connected (or the wallet is on an unsupported chain). */
export const defaultChainId = chains[0].id;

const ANVIL_FLAG = "skate.anvil.connected";
const store = {
  get: () => {
    try {
      return localStorage.getItem(ANVIL_FLAG) === "1";
    } catch {
      return false;
    }
  },
  set: (on: boolean) => {
    try {
      if (on) localStorage.setItem(ANVIL_FLAG, "1");
      else localStorage.removeItem(ANVIL_FLAG);
    } catch {
      /* storage unavailable */
    }
  },
};

const anvilIcon =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="6" fill="#0c2236"/><path d="M6 11h16l-3 4h-3v4h3v2H9v-2h3v-4H8z" fill="#e4eef5"/></svg>`,
  );

/**
 * Dev-only wallet: wagmi's mock connector bound to anvil account #2. Anvil keeps dev accounts unlocked, so the mock's
 * pass-through of eth_sendTransaction and eth_signTypedData_v4 to the node is a real signer. Reconnects across
 * reloads only if it was connected before.
 */
const anvilWallet = (): Wallet => ({
  id: "anvil-dev",
  name: "Anvil dev account #2",
  iconUrl: anvilIcon,
  iconBackground: "#0c2236",
  installed: true,
  createConnector: (walletDetails) =>
    createConnector((config) => {
      const base = mock({ accounts: [ANVIL_ACCOUNT], features: { defaultConnected: true, reconnect: true } })(config);
      return {
        ...base,
        ...walletDetails,
        async connect(params) {
          const r = await base.connect.call(this, params as never);
          store.set(true);
          return r;
        },
        async disconnect() {
          store.set(false);
          await base.disconnect.call(this);
        },
        async isAuthorized() {
          return store.get();
        },
      } as typeof base;
    }),
});

const wallets: WalletList = [
  {
    groupName: "Wallets",
    wallets: [
      ...(ENABLE_ANVIL ? [anvilWallet] : []),
      injectedWallet,
      metaMaskWallet,
      rabbyWallet,
      coinbaseWallet,
      ...(WALLETCONNECT_PROJECT_ID ? [rainbowWallet, walletConnectWallet] : []),
    ],
  },
];

const connectors = connectorsForWallets(wallets, {
  appName: "Skate",
  // Only WalletConnect-based wallets use this; they're hidden unless a real project id is configured.
  projectId: WALLETCONNECT_PROJECT_ID || "00000000000000000000000000000000",
});

const transports = Object.fromEntries(
  chains.map((c) => [
    c.id,
    http(c.id === robinhoodTestnet.id && ROBINHOOD_RPC_URL ? ROBINHOOD_RPC_URL : undefined, { batch: true }),
  ]),
);

export const wagmiConfig = createConfig({
  chains,
  connectors,
  transports,
  pollingInterval: 2_000,
  ssr: false,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}

export function explorerTxUrl(chainId: number, hash: string): string | null {
  const c = chains.find((x) => x.id === chainId);
  const base = c?.blockExplorers?.default.url;
  return base ? `${base}/tx/${hash}` : null;
}

export const chainName = (chainId: number) => chains.find((c) => c.id === chainId)?.name ?? `Chain ${chainId}`;
