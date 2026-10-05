export interface Env {
  MAINNET_RPC_URL?: string;
  TESTNET_RPC_URL?: string;
  /** Testnet SkateMockFeed addresses; empty/unset = skip that feed. */
  FEED_NVDA?: string;
  FEED_MSTR?: string;
  FEED_CBBTC?: string;
  FEED_USDG?: string;
  /** While a market is open, re-stamp unchanged testnet feeds this often (seconds, default 300). */
  KEEPER_REFRESH_SECONDS?: string;
  /** Secret. Testnet keeper key (updater on every mock feed). */
  KEEPER_PK?: string;
}
