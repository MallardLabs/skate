/*
 * Every read here is a direct import.meta.env.X (never the whole object), so a production build folds the dev-only
 * switches to `false`, drops their code and data, and inlines no other env value.
 */

/**
 * Local anvil chain + mock "dev account" wallet. On with `pnpm dev:anvil` or VITE_ENABLE_ANVIL=1; production builds
 * never include it.
 */
export const ENABLE_ANVIL =
  !import.meta.env.PROD &&
  (import.meta.env.VITE_ENABLE_ANVIL === "1" || (import.meta.env.MODE === "anvil" && import.meta.env.VITE_ENABLE_ANVIL !== "0"));

/**
 * Dev-only: list the isolated LAB market from contracts/deployments/46630.lab.json (see README "Liquidation lab").
 * On with `pnpm dev:lab` or VITE_ENABLE_LAB=1; production builds never include it.
 */
export const ENABLE_LAB =
  !import.meta.env.PROD &&
  (import.meta.env.VITE_ENABLE_LAB === "1" || (import.meta.env.MODE === "lab" && import.meta.env.VITE_ENABLE_LAB !== "0"));

/**
 * Dev-only throwaway key for the "Dev key" wallet, which signs locally (works on testnet, unlike the anvil mock).
 * Read from SKATE_DEV_WALLET_PK by vite.config.ts on `vite serve` only, so it can't reach a production bundle.
 */
declare const __SKATE_DEV_WALLET_PK__: string;
export const DEV_WALLET_PK = (import.meta.env.PROD ? "" : __SKATE_DEV_WALLET_PK__) as `0x${string}` | "";

/** Serve the bundled funding fixture instead of calling the worker. Dev only. */
export const FUNDING_FIXTURE =
  !import.meta.env.PROD &&
  (import.meta.env.VITE_FUNDING_FIXTURE === "1" ||
    ((import.meta.env.MODE === "anvil" || import.meta.env.MODE === "lab") && import.meta.env.VITE_FUNDING_FIXTURE !== "0"));

/**
 * Production builds default to the deployed worker (Mallard Labs Cloudflare); dev defaults to `wrangler dev`.
 * VITE_FUNDING_API_URL overrides it; vite.config.ts refuses a production build with a local or plain-http one.
 */
export const FUNDING_API_URL = (
  (import.meta.env.VITE_FUNDING_API_URL as string | undefined) ||
  (import.meta.env.PROD ? "https://skate-worker.mallard.workers.dev" : "http://127.0.0.1:8787")
).replace(/\/$/, "");

export const WALLETCONNECT_PROJECT_ID = (import.meta.env.VITE_WALLETCONNECT_PROJECT_ID as string | undefined) || "";
/** The testnet RPC tried after the browser's own (lib/network.ts). Production builds refuse a local or plain-http one. */
export const ROBINHOOD_RPC_URL = (import.meta.env.VITE_ROBINHOOD_RPC_URL as string | undefined) || "";

/** The git commit this bundle was built from (vite.config.ts), "-dirty" when the tree had changes (never in a release). */
declare const __SKATE_COMMIT__: string;
export const BUILD_COMMIT = __SKATE_COMMIT__;

/** Anvil dev account #2. Anvil keeps it unlocked, so eth_sendTransaction / eth_signTypedData_v4 work over RPC. */
export const ANVIL_ACCOUNT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
