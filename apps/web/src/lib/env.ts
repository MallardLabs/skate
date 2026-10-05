const env = import.meta.env;
const anvilMode = env.MODE === "anvil";
const labMode = env.MODE === "lab";

/** Local anvil chain + mock "dev account" wallet. On with `pnpm dev:anvil` or VITE_ENABLE_ANVIL=1. */
export const ENABLE_ANVIL = env.VITE_ENABLE_ANVIL === "1" || (anvilMode && env.VITE_ENABLE_ANVIL !== "0");

/**
 * Dev-only: list the isolated LAB market from contracts/deployments/46630.lab.json (see README "Liquidation lab").
 * On with `pnpm dev:lab` or VITE_ENABLE_LAB=1; production builds never include it.
 */
// Direct import.meta.env reads (not `env.`) so builds fold this to `false` and drop the LAB code and data.
export const ENABLE_LAB =
  !import.meta.env.PROD &&
  (import.meta.env.VITE_ENABLE_LAB === "1" || (import.meta.env.MODE === "lab" && import.meta.env.VITE_ENABLE_LAB !== "0"));

/**
 * Dev-only throwaway key for the "Dev key" wallet, which signs locally (works on testnet, unlike the anvil mock).
 * Read from SKATE_DEV_WALLET_PK by vite.config.ts on `vite serve` only, so it can't reach a production bundle.
 */
declare const __SKATE_DEV_WALLET_PK__: string;
export const DEV_WALLET_PK = (import.meta.env.PROD ? "" : __SKATE_DEV_WALLET_PK__) as `0x${string}` | "";

/** Serve the bundled funding fixture instead of calling the worker. */
export const FUNDING_FIXTURE =
  env.VITE_FUNDING_FIXTURE === "1" || ((anvilMode || labMode) && env.VITE_FUNDING_FIXTURE !== "0");

/** Production builds default to the deployed worker (Mallard Labs Cloudflare); dev defaults to `wrangler dev`. */
const DEFAULT_FUNDING_API_URL = env.PROD ? "https://skate-worker.mallard.workers.dev" : "http://127.0.0.1:8787";
export const FUNDING_API_URL = ((env.VITE_FUNDING_API_URL as string | undefined) || DEFAULT_FUNDING_API_URL).replace(
  /\/$/,
  "",
);

export const WALLETCONNECT_PROJECT_ID = (env.VITE_WALLETCONNECT_PROJECT_ID as string | undefined) || "";
export const ROBINHOOD_RPC_URL = (env.VITE_ROBINHOOD_RPC_URL as string | undefined) || "";

/** Anvil dev account #2. Anvil keeps it unlocked, so eth_sendTransaction / eth_signTypedData_v4 work over RPC. */
export const ANVIL_ACCOUNT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
