const env = import.meta.env;
const anvilMode = env.MODE === "anvil";

/** Local anvil chain + mock "dev account" wallet. On with `pnpm dev:anvil` or VITE_ENABLE_ANVIL=1. */
export const ENABLE_ANVIL = env.VITE_ENABLE_ANVIL === "1" || (anvilMode && env.VITE_ENABLE_ANVIL !== "0");

/** Serve the bundled funding fixture instead of calling the worker. */
export const FUNDING_FIXTURE = env.VITE_FUNDING_FIXTURE === "1" || (anvilMode && env.VITE_FUNDING_FIXTURE !== "0");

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
