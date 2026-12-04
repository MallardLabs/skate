export interface Env {
  /**
   * Comma-separated RPC lists, tried in order. A URL that carries a provider key in its path or query must be set as a
   * secret (`wrangler secret put`), never a plain var: vars are visible in the dashboard and the deploy logs.
   */
  MAINNET_RPC_URL?: string;
  TESTNET_RPC_URL?: string;
  /**
   * Secret, optional. The one RPC the keeper reads signing state from and sends through (a private, keyed one). Unset =
   * the first entry of TESTNET_RPC_URL, Robinhood's own; never a third-party fallback.
   */
  KEEPER_RPC_URL?: string;
  /**
   * The Base mirror keeper (src/mirror): Base mainnet RPCs it reads the markets it copies from, and Base Sepolia RPCs
   * it signs on. Base Sepolia's signing reads and sends go to the first entry (Base's own), then to the others in order
   * when it fails, as it refuses Cloudflare's egress about half the time (keeper/chains.ts BASE_SEPOLIA): so unlike
   * Robinhood Chain testnet, a third-party entry can answer what the keeper signs over there. Gas and fee caps and the
   * contracts' own checks bound that. Comma-separated lists; unset = public defaults.
   */
  BASE_RPC_URL?: string;
  BASE_SEPOLIA_RPC_URL?: string;
  /** Testnet SkateMockFeed addresses; empty/unset = skip that feed. */
  FEED_NVDA?: string;
  FEED_MSTR?: string;
  FEED_CBBTC?: string;
  FEED_SYRUPUSDG?: string;
  FEED_USDG?: string;
  FEED_MGLO?: string;
  FEED_SUSDE?: string;
  /**
   * syrupUSDG's yield (decimal APY, e.g. "0.05"). Only used when the mainnet exchange rate can't be read: the keeper then
   * grows the testnet syrupUSDG feed at this rate so it keeps accruing. Defaults to DEFAULT_SYRUP_APY.
   */
  SYRUP_APY?: string;
  /** spUSDG's yield (decimal APY) for /v1/yields when the mainnet vault can't be read. Defaults to 0.038. */
  SPUSDG_APY?: string;
  /** mGLO's and sUSDe's yields (decimal APY) when their live rate can't be read: /v1/yields reports them, and the
   * keeper grows their testnet feeds at them. Default to DEFAULT_MGLO_APY and DEFAULT_SUSDE_APY. */
  MGLO_APY?: string;
  SUSDE_APY?: string;
  /**
   * Rate keeper: target borrow APY per market key (the SDK's marketKey, the symbol for every market from before v12),
   * as JSON, e.g. {"cbBTC":0.049,"NVDA":0.063}. Markets without an entry are left alone; empty/unset = rate keeper off.
   */
  RATE_TARGETS?: string;
  /**
   * Rate keeper: testnet markets that copy a Robinhood Chain mainnet market's supply and borrow, as JSON, market key →
   * mainnet Morpho market id, e.g. {"NVDA-galaxy":"0xf5ff…6e4c"}. Off while RATE_TARGETS is unset. Empty/unset = none.
   */
  RATE_MIRRORS?: string;
  /**
   * Optional rate keeper ramp, e.g. "0.92": while a market's rate at target is more than 0.5% under its target, hold
   * utilization at least this high so the IRM catches up in days instead of weeks, at the price of a borrow APY above
   * target meanwhile (x1.6 at 92%, x2.5 at 95%). Empty/unset = no ramp: the APY sits on target from the first run.
   */
  RATE_RAMP_UTILIZATION?: string;
  /**
   * Testnet SkateMarketMaker. When set, the keeper calls alignAll() after pushing prices, playing the arbitrageurs that
   * keep mainnet pools at the market price. Empty/unset = skip.
   */
  MARKET_MAKER?: string;
  /** Secret. Testnet keeper key: updater on every mock feed, and the rate keeper's borrower (SetupRateKeeper). */
  KEEPER_PK?: string;
  /**
   * Secret, optional. A key of its own for chunk fills, so a flood of orders can only spend its ETH. The factory must
   * name its address as keeper (setKeeper) before fills go out. Unset = KEEPER_PK.
   */
  KEEPER_FILL_PK?: string;
  /**
   * USDG (whole units) the trims step leaves in the keeper for the rate keeper's repays. Unset = what one run of the
   * rate keeper could repay: per market in RATE_TARGETS, the keeper's debt there or a tenth of its supply, if less.
   */
  TRIMS_USDG_RESERVE?: string;
  /** The operator's Telegram chat id for keeper alerts (short or failed trims, low balances), sent by the alert bot. */
  KEEPER_ALERT_CHAT?: string;
  /**
   * Keeper state that must outlive a run: the run lease, chunk and trim scan cursors, chunk backoffs, the sequencer
   * gate, the trims' borrower index and last summary, the feeds' window anchors, and which operator alerts went out.
   * Unset = the best-effort cache (isolate memory + Cache API), which can forget between runs.
   */
  KEEPER?: KVNamespace;
  /**
   * "1": Telegram subscribers also hear, at most weekly per market, when another listed market on the same collateral
   * borrows meaningfully cheaper and their position fits there. Unset = only delistings (always on with alerts).
   */
  ALERTS_MOVE_HINTS?: string;
  /** Telegram liquidation alerts: link tokens, subscriptions and rate limits. Unset = alerts off. */
  ALERTS?: KVNamespace;
  /** Workers Rate Limiting for the signed alert routes, per IP. Unbound = an isolate-local limiter (src/alerts/limits.ts). */
  ALERTS_LIMITER?: RateLimit;
  /** Secret. The alert bot's token from @BotFather. */
  TELEGRAM_BOT_TOKEN?: string;
  /** Secret. The `secret_token` passed to setWebhook; Telegram echoes it in X-Telegram-Bot-Api-Secret-Token. */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** The alert bot's username (without @), for t.me links. */
  TELEGRAM_BOT_USERNAME?: string;
}
