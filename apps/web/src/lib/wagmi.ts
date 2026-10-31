import { connectorsForWallets, type Wallet, type WalletList } from "@rainbow-me/rainbowkit";
import {
  coinbaseWallet,
  injectedWallet,
  phantomWallet,
  rabbyWallet,
  rainbowWallet,
  trustWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { baseSepolia, localAnvil, robinhoodMainnet, robinhoodTestnet } from "@skate/sdk";
import { createWalletClient, isAddressEqual, type Account, type Address, type Chain, type LocalAccount, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createConfig, createConnector, type CreateConnectorFn } from "wagmi";
import { mock } from "wagmi/connectors";
import { ANVIL_ACCOUNT, DEV_WALLET_PK, ENABLE_ANVIL, ROBINHOOD_RPC_URL, WALLETCONNECT_PROJECT_ID } from "./env";
import { rpcTransport, type ViewNetwork } from "./network";
import type { NetworkStatus } from "./skate";

/** The app's chains. Anvil first when enabled: the mock connector talks to chains[0]'s RPC. */
export const chains = (ENABLE_ANVIL ? [localAnvil, robinhoodTestnet, baseSepolia] : [robinhoodTestnet, baseSepolia]) as [Chain, ...Chain[]];

/**
 * Chains wagmi knows but the app never reads or sends on: mainnet, which the mainnet view reads through its own client
 * (lib/mainnet.ts). Knowing it, a wallet there isn't "unsupported" to RainbowKit; the testnet app still treats it as
 * the wrong network (useNetwork looks at `chains` only).
 */
const readOnlyChains: Chain[] = [robinhoodMainnet];
const allChains = [...chains, ...readOnlyChains] as [Chain, ...Chain[]];

/** Robinhood Chain testnet's place in the app (anvil's when enabled): the default view's chain. */
export const defaultChainId = chains[0].id;

/** The chain each view of the app reads and sends on (mainnet's view reads Robinhood mainnet through lib/mainnet.ts). */
export function viewChainId(view: ViewNetwork): number {
  return view === "base" ? baseSepolia.id : view === "mainnet" ? robinhoodMainnet.id : defaultChainId;
}

/** The view a chain the app trades on belongs to, or null for one it doesn't. */
export function viewForChain(chainId: number): ViewNetwork | null {
  if (chainId === baseSepolia.id) return "base";
  return chains.some((c) => c.id === chainId) ? "testnet" : null;
}

/** The build's RPC for a chain (VITE_ROBINHOOD_RPC_URL, testnet only). */
const buildRpc = (c: Chain) => (c.id === robinhoodTestnet.id && ROBINHOOD_RPC_URL) || undefined;

/** Remembers whether a dev wallet was connected, so it reconnects across reloads only then. */
const flagStore = (key: string) => ({
  get: () => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  },
  set: (on: boolean) => {
    try {
      if (on) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch {
      /* storage unavailable */
    }
  },
});
const store = flagStore("skate.anvil.connected");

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

const devKeyIcon =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="6" fill="#3a1020"/><circle cx="11" cy="14" r="4" fill="none" stroke="#f5e4ea" stroke-width="2"/><path d="M15 14h8v3M20 14v2" stroke="#f5e4ea" stroke-width="2" fill="none"/></svg>`,
  );

/**
 * The dev key's wallet client. The runner pins every prompt to the job's address (tx.ts makeIo, 2026-10-29 S-06), and
 * viem hands an address to the RPC to sign (eth_sendTransaction, eth_signTypedData_v4), which a public node refuses.
 * For its own address this client signs with the key and sends raw instead; any other address it refuses, as a wallet
 * would (2026-10-29 final F-14). Production connectors have no getClient, so wagmi never reaches this.
 */
export function devKeyClient(account: LocalAccount, chain: Chain, transport: Transport) {
  const own = (a: Account | Address | null | undefined): LocalAccount => {
    const address = typeof a === "string" ? a : a?.address;
    if (address !== undefined && !isAddressEqual(address, account.address)) throw new Error(`The dev key can't sign for ${address}.`);
    return account;
  };
  return createWalletClient({ account, chain, transport }).extend((c) => ({
    sendTransaction: ((args: Parameters<typeof c.sendTransaction>[0]) => c.sendTransaction({ ...args, account: own(args.account) })) as typeof c.sendTransaction,
    writeContract: ((args: Parameters<typeof c.writeContract>[0]) => c.writeContract({ ...args, account: own(args.account) })) as typeof c.writeContract,
    signTypedData: ((args: Parameters<typeof c.signTypedData>[0]) => c.signTypedData({ ...args, account: own(args.account) })) as typeof c.signTypedData,
  }));
}

/**
 * Dev-only wallet for testnet: wagmi's mock connector for connect/chain plumbing, but transactions and signatures go
 * through a viem wallet client holding the throwaway DEV_WALLET_PK, so they're signed locally and sent raw. Only
 * listed when that key is set, which only `vite serve` can do.
 */
const devKeyWallet = (): Wallet => {
  const account = privateKeyToAccount(DEV_WALLET_PK as `0x${string}`);
  const devStore = flagStore("skate.devkey.connected");
  return {
    id: "dev-key",
    name: `Dev key ${account.address.slice(0, 6)}…${account.address.slice(-4)}`,
    iconUrl: devKeyIcon,
    iconBackground: "#3a1020",
    installed: true,
    createConnector: (walletDetails) =>
      createConnector((config) => {
        const base = mock({ accounts: [account.address], features: { defaultConnected: true, reconnect: true } })(config);
        return {
          ...base,
          ...walletDetails,
          async connect(params) {
            const r = await base.connect.call(this, params as never);
            devStore.set(true);
            return r;
          },
          async disconnect() {
            devStore.set(false);
            await base.disconnect.call(this);
          },
          async getAccounts() {
            return [account.address];
          },
          async isAuthorized() {
            return devStore.get();
          },
          async getClient({ chainId } = {}) {
            const chain = config.chains.find((c) => c.id === chainId) ?? config.chains[0];
            return devKeyClient(account, chain, rpcTransport(chain, buildRpc(chain)));
          },
        } as typeof base;
      }),
  };
};

const wallets: WalletList = [
  {
    groupName: "Wallets",
    wallets: [
      ...(DEV_WALLET_PK ? [devKeyWallet] : []),
      ...(ENABLE_ANVIL ? [anvilWallet] : []),
      // No metaMaskWallet: the MetaMask SDK's licence is non-commercial, and EIP-6963 discovery lists the extension.
      injectedWallet,
      rabbyWallet,
      coinbaseWallet,
      // Phantom is injected-only, so it needs no WalletConnect id.
      phantomWallet,
      ...(WALLETCONNECT_PROJECT_ID ? [walletConnectWallet, rainbowWallet, trustWallet] : []),
    ],
  },
];

/*
 * WalletConnect and the Coinbase Wallet SDK are about 200 KB (gzip) that wagmi's reconnect would download on every
 * page load, just to ask each connector for its provider. They wait until the connect drawer first opens
 * (armSdkWallets), except the one used last, which still loads straight away so it reconnects after a reload.
 */
let sdkWalletsArmed = false;
export const armSdkWallets = () => {
  sdkWalletsArmed = true;
};
const SDK_CONNECTORS = new Set(["walletConnect", "coinbaseWallet"]);
const deferSdk =
  (fn: CreateConnectorFn): CreateConnectorFn =>
  (config) => {
    const c = fn(config);
    if (!SDK_CONNECTORS.has(c.type)) return c;
    return {
      ...c,
      async getProvider(params) {
        // No provider reads as "not connected" to reconnect, which then skips the connector.
        if (!sdkWalletsArmed && (await config.storage?.getItem("recentConnectorId")) !== c.id) return undefined as never;
        return c.getProvider.call(this, params);
      },
    };
  };

const connectors = connectorsForWallets(wallets, {
  appName: "skate9",
  // Only WalletConnect-based wallets use this; they're hidden unless a real project id is configured.
  projectId: WALLETCONNECT_PROJECT_ID || "00000000000000000000000000000000",
}).map(deferSdk);

const transports = Object.fromEntries(allChains.map((c) => [c.id, rpcTransport(c, buildRpc(c), { batch: true })]));

export const wagmiConfig = createConfig({
  chains: allChains,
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

const explorer = (chainId: number) => allChains.find((x) => x.id === chainId)?.blockExplorers?.default.url ?? null;

export function explorerTxUrl(chainId: number, hash: string): string | null {
  const base = explorer(chainId);
  return base ? `${base}/tx/${hash}` : null;
}

export function explorerAddressUrl(chainId: number, address: string): string | null {
  const base = explorer(chainId);
  return base ? `${base}/address/${address}` : null;
}

export const explorerHomeUrl = explorer;

export const chainName = (chainId: number) => allChains.find((c) => c.id === chainId)?.name ?? `Chain ${chainId}`;

/**
 * What the header does about the wallet's chain in each view. The mainnet view is read-only, so any chain is fine
 * there and its explorer is mainnet's; the app on a testnet asks a wallet on any other chain to switch to that one.
 */
export function walletChainPlan(
  view: ViewNetwork,
  status: NetworkStatus["kind"],
  readChainId: number,
): { switchTo: number | null; explorerChainId: number } {
  if (view === "mainnet") return { switchTo: null, explorerChainId: robinhoodMainnet.id };
  return { switchTo: status === "unsupported" ? readChainId : null, explorerChainId: readChainId };
}
