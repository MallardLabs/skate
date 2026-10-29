// Public response types for the Skate worker API. Dependency-free so the web app can copy this file verbatim.

export type Venue = 'hyperliquid' | 'lighter' | 'arcus' | 'binance' | 'bitget';

export const VENUES: readonly Venue[] = ['hyperliquid', 'lighter', 'arcus', 'binance', 'bitget'];

export interface VenueFunding {
  venue: Venue;
  /** Skate asset key, e.g. 'NVDA'. */
  asset: string;
  /** Venue-native market name, e.g. 'xyz:NVDA', 'NVDAUSDT', 'NVDA-USD'. */
  symbol: string;
  /** Human trading page on the venue. */
  marketUrl: string;
  /** Annualized decimal (0.0548 = 5.48%/yr). Positive = longs pay shorts. */
  currentApr: number | null;
  /** Time-weighted: total funding paid over the trailing 7 days × 365 / days. */
  apr7d: number | null;
  /** Time-weighted: total funding paid over the trailing 30 days × 365 / days. */
  apr30d: number | null;
  /** Settlement interval in hours. */
  intervalHours: number;
  /** Next settlement, unix ms. */
  nextFundingTime: number | null;
  markPrice: number | null;
  /** Caveats, e.g. 'Off-hours: funding locked to base rate'. */
  notes?: string[];
  /**
   * Set when the venue's current-rate request failed. Current fields are then null; apr7d/apr30d are still
   * filled if the (separately cached) history succeeded.
   */
  error?: string;
  /** Forecast average funding by holding period. Absent when none is published, it is stale or it failed checks. */
  forecast?: FundingForecast;
}

export interface FundingResponse {
  /** Unix ms. */
  updatedAt: number;
  /** Keyed by asset. Venues that do not list an asset are omitted from its array. */
  assets: Record<string, VenueFunding[]>;
  /** Unix ms: the origin of the forecasts merged into the rows, when there are any. */
  forecastAsOf?: number;
}

/** Holding periods a funding forecast covers, in days. */
export const FORECAST_HORIZONS = [7, 30, 90, 180, 365] as const;
export type ForecastHorizon = (typeof FORECAST_HORIZONS)[number];

export interface HorizonFunding {
  /** Expected average funding over the horizon, per year (the mean). Same measure as apr30d. */
  expected: number;
  /** The 80% range: the 10th and 90th percentiles. */
  range: [low: number, high: number];
  /** The range borrows the spread of other assets' errors (too little history of its own): show it as rough. */
  rough?: boolean;
  /** Which errors the range came from: "series", "class", "pooled" or "pooled-crypto" (the last two are rough). */
  bandQuality?: string;
}

export interface FundingForecast {
  /** Unix ms: the forecast's origin. It uses funding settled before this. */
  asOf: number;
  model: string;
  horizons: Partial<Record<ForecastHorizon, HorizonFunding>>;
}

/** GET /v1/funding/forecast: the published forecast as the worker checked it, keyed by 'venue:asset'. */
export interface ForecastStatusResponse {
  /**
   * 'ok': merged into /v1/funding. Otherwise why not: no bucket bound, turned off, no file, the file failed its checks,
   * it is too old, or R2 couldn't be read.
   */
  status: 'ok' | 'unbound' | 'off' | 'missing' | 'invalid' | 'stale' | 'unavailable';
  asOf?: number;
  model?: string;
  note?: string;
  rows?: Record<string, FundingForecast>;
  /** Rows or horizons the checks left out, and why. */
  dropped?: string[];
  error?: string;
}

/** GET /v1/yields: native yields of yield-bearing collateral, keyed by market symbol. */
export interface YieldsResponse {
  /** Unix ms. */
  updatedAt: number;
  assets: Record<string, AssetYield>;
}

export interface AssetYield {
  /** Decimal APY, compounded (0.05 = 5%/yr). */
  apy: number;
  /**
   * 'mainnet-feed-30d': growth of the mainnet exchange-rate feed over its last 30 daily rounds (syrupUSDG: Chainlink's
   * syrupUSDG / USDG on Robinhood Chain). 'mainnet-vault-rate': the mainnet vault's savings rate now (spUSDG: Spark's
   * vsr). 'fallback': that read failed, so this is the worker's SYRUP_APY / SPUSDG_APY.
   */
  source: 'mainnet-feed-30d' | 'mainnet-vault-rate' | 'fallback';
  /** Unix seconds: the feed's latest round or the mainnet block read, or now for a fallback. */
  asOf: number;
}

/** GET /v1/markets: each testnet market's borrow rate and fees, as the SDK's readMarketSnapshot reads them. */
export interface MarketRatesResponse {
  /** 46630, Robinhood Chain testnet. */
  chainId: number;
  /** Unix ms, when the markets were read. */
  updatedAt: number;
  /** Keyed by market symbol, as in the SDK deployment. A market whose read failed is left out. */
  markets: Record<string, MarketRates>;
}

export interface MarketRates {
  /** Per second, scaled 1e18, as a decimal string (bigint-safe). */
  borrowRatePerSecond: string;
  /** Decimal APY, compounded (0.055 = 5.5%/yr). */
  borrowApy: number;
  /** skate9's fee on each trade of a position held in a skate9 account, in bps. */
  tradeFeeBps: number;
  /** The Uniswap pool's LP fee, in bps (0 for a vault market). */
  swapFeeBps: number;
}

/** Testnet mock feeds the keeper writes: the stocks (24/5), then cbBTC, syrupUSDG and USDG (24/7). */
export type FeedKey = 'NVDA' | 'MSTR' | 'CBBTC' | 'SYRUPUSDG' | 'USDG';

export interface FeedReading {
  address: string;
  /** Raw int256 answer as a decimal string (bigint-safe). */
  answer: string;
  /** answer / 10^decimals. */
  price: number;
  decimals: number;
  /** Unix seconds, as reported by latestRoundData(). */
  updatedAt: number;
}

export interface KeeperFeedStatus {
  feed: FeedKey;
  /** The mainnet feed the testnet one copies. SYRUPUSDG is an exchange rate in USDG (18 decimals), not a USD price. */
  mainnet: FeedReading | null;
  /** Null when the testnet feed address is not configured or the read failed. */
  testnet: FeedReading | null;
  /**
   * Underlying market is trading: Robinhood's 24/5 session (Sun 20:00 → Fri 20:00 ET) for stock feeds, always true
   * for CBBTC/SYRUPUSDG/USDG. Mainnet staleness can't tell this: the feeds are deviation-triggered (0.5%) with a 24h heartbeat,
   * so multi-hour gaps between rounds are normal while open. Informational: the keeper copies each mainnet round with
   * its own publish time whatever the hours, so the testnet feed ages as mainnet's does.
   */
  marketOpen: boolean;
  /** Seconds since the mainnet round was published. Informational only. */
  mainnetAgeSeconds: number | null;
  /** Latest testnet block timestamp minus the testnet round's updatedAt. */
  testnetAgeSeconds: number | null;
  /** Testnet round past the 24h heartbeat and grace (26 h), i.e. what the SDK reports as `priceStale` (null when not configured). */
  testnetStale: boolean | null;
  /** Testnet carries the same answer as mainnet. */
  inSync: boolean;
  error?: string;
}

export type KeeperAction =
  | {
      feed: FeedKey;
      action: 'updated';
      /** 'new round' = mainnet published the same answer again (its heartbeat), copied with its time. */
      reason: 'answer changed' | 'new round';
      txHash: string;
      answer: string;
      publishedAt: number;
      clamped: boolean;
      /** SYRUPUSDG only: the mainnet exchange rate couldn't be read, so the answer was grown at SYRUP_APY instead. */
      accrued?: boolean;
    }
  | { feed: FeedKey; action: 'skipped'; reason: string }
  | { feed: FeedKey; action: 'failed'; error: string };

export interface KeeperRunSummary {
  /** Unix ms. */
  startedAt: number;
  durationMs: number;
  keeper: string | null;
  /** Set when the whole run aborted (e.g. KEEPER_PK unset, RPC down). */
  error?: string;
  results: KeeperAction[];
  /** Pool alignment after the feed updates (absent when MARKET_MAKER is unset). */
  align?: KeeperAlign;
}

/** The keeper's arbitrage step: swap testnet pools that drifted from the oracle back to it. */
export type KeeperAlign =
  | { action: 'aligned'; pools: number[]; txHash: string }
  | { action: 'skipped'; reason: string }
  | { action: 'failed'; error: string };

export interface KeeperStatusResponse {
  updatedAt: number;
  lastRun: KeeperRunSummary | null;
  feeds: KeeperFeedStatus[];
  /** The rate keeper: each market's borrow rate against its target, and what the keeper does about it. */
  rates: RateKeeperStatus;
  /** The trims step's last run; null before the first one (or without the KEEPER binding, after a restart). */
  trims?: TrimsRunSummary | null;
  /** Whether chunk fills may run, as the chunk keeper's sequencer gate last recorded it. */
  sequencer?: SequencerStatus;
  /** The current factory's exchange-hours session (v9); null on a factory without one. */
  session?: SessionStatus | null;
  /** The Base mirror keeper's last run (src/mirror); null before the first one. */
  mirror?: MirrorRunSummary | null;
  /** The other chains' trims and chunk-fill gate (Base Sepolia's), by chain id; `trims` and `sequencer` are Robinhood's. */
  chains?: Record<string, { trims: TrimsRunSummary | null; sequencer: SequencerStatus }>;
}

/** One thing the Base mirror keeper did (or failed to) on a market: a feed, a rate, a supply, a borrow… */
export interface MirrorAction {
  market: string;
  action: string;
  txHash?: `0x${string}`;
  detail?: string;
  error?: string;
}

/** The Base mirror keeper's run (src/mirror/run.ts). */
export interface MirrorRunSummary {
  startedAt: number;
  durationMs: number;
  chainId: number | null;
  actions: MirrorAction[];
  error?: string;
}

/**
 * The chunk keeper's sequencer gate. The chain has no uptime feed, so the keeper watches the chain's own clock on every
 * RPC it has: fills stop while the sequencer is down and for an hour after it comes back.
 */
export interface SequencerStatus {
  /** Whether chunk fills may run now. */
  fill: boolean;
  /** Every RPC's head lags: the sequencer looks halted. */
  down: boolean;
  /** Why fills are off. */
  reason?: string;
  /** Unix ms: since when every RPC's head has lagged, while it does. */
  downSince?: number;
  /** Unix ms: when the hour of grace began. */
  resumedAt?: number;
  /** Unix ms: when a run last saw the chain keeping up. */
  seenAt?: number;
}

export interface SessionStatus {
  /**
   * The factory's sessionClosed(): Saturday 00:00 to Monday 02:00 UTC, and holidays the owner scheduled. No keeper
   * fills on stock markets meanwhile. Null when it couldn't be read.
   */
  closed: boolean | null;
}

/** One trim (or trim permission sync) in a run. */
export interface TrimsRunAction {
  /** The account, shortened (0x1234abcd). */
  account: string;
  symbol: string;
  /** 'short': it waits for USDG past what the rate keeper keeps. 'synced': the account was asked to follow the listing. */
  action: 'trimmed' | 'short' | 'failed' | 'synced';
  /** USDG repaid. */
  repaid?: number;
  reason?: string;
}

/** The trims step's last run: what it did, what it could see, and what it couldn't. */
export interface TrimsRunSummary {
  /** Unix ms. */
  startedAt: number;
  durationMs: number;
  counts: { trimmed: number; short: number; failed: number; synced: number };
  /** The run's trims and syncs, the first 50 (the counts cover all). */
  actions: TrimsRunAction[];
  /** The keeper's USDG (whole units), and the part kept for the rate keeper's repays; null when unreadable. */
  keeperUsdg: number | null;
  reserveUsdg: number;
  /** The keeper's ETH; null when unreadable. */
  keeperEth: number | null;
  /** Borrowers the keeper knows of, each checked every run. */
  borrowers: number;
  /** Pages of every account read this run (the background rotation), of all of them. */
  pages: { read: number; total: number };
  /** Accounts each factory lists (null when it couldn't be read): the current one, the previous one, older ones. */
  factories: { version: number; accounts: number | null }[];
  /** Markets not trimmed this run, and why: snapshot failed, trims unknown, trim contract not pinned, price paused. */
  skipped: { symbol: string; reason: string }[];
  /** Set when the whole run was skipped or aborted. */
  error?: string;
}

/**
 * The rate keeper steers each testnet market's utilization so AdaptiveCurveIrm's borrow APY sits at a mainnet-like
 * target (RATE_TARGETS). It moves its own borrow position: borrowing pushes utilization (and the rate) up, repaying
 * pulls it down. Above target it holds utilization under 90% so the IRM's rate at target decays; below target, above
 * 90% so it grows; on target, at 90%.
 */
export interface RateKeeperStatus {
  /** Empty when the markets can't be read (no testnet deployment in @skate/sdk, RPC down); see `error`. */
  markets: RateMarketStatus[];
  lastRun: RatesRunSummary | null;
  error?: string;
}

export type RateAction = 'borrow' | 'repay' | 'hold';

export interface RateMarketStatus {
  /** Market symbol, e.g. "cbBTC". */
  market: string;
  /** Borrow APY now (decimal, 0.055 = 5.5%), as the app shows it. */
  borrowApy: number;
  /** RATE_TARGETS entry; null = the keeper leaves this market alone. */
  targetApy: number | null;
  /** The IRM's rate at target (the borrow APY at 90% utilization), adapted to now. */
  rateAtTargetApy: number;
  utilization: number;
  /** Where the keeper wants utilization so the borrow APY equals the target, after its caps. */
  targetUtilization: number | null;
  /** The keeper's own debt in this market, USDG. */
  keeperDebt: number;
  /** What the keeper does next run: borrow or repay `amount` USDG, or hold. */
  action: RateAction;
  amount: number;
  reason: string;
}

export type RateMove =
  | { market: string; action: 'borrow' | 'repay'; amount: number; txHash: string; borrowApy: number; expectedApy: number }
  | { market: string; action: 'hold'; reason: string; borrowApy: number }
  | { market: string; action: 'failed'; error: string };

export interface RatesRunSummary {
  /** Unix ms. */
  startedAt: number;
  durationMs: number;
  keeper: string | null;
  /** Set when the whole step was skipped or aborted. */
  error?: string;
  moves: RateMove[];
}

/** GET /v1/alerts/config. `telegram` is false until the worker has the ALERTS KV binding and the Telegram settings. */
export interface AlertsConfigResponse {
  telegram: boolean;
  /** The bot's username (no @), when `telegram` is true. */
  botUsername?: string;
}

/** Health factor thresholds a subscriber can pick. */
export type AlertThreshold = 1.25 | 1.15 | 1.05;

/**
 * POST /v1/alerts/telegram/link, /unlink and /threshold body: the fields of the message the wallet signs (alertsMessage
 * in @skate/worker/client) and its signature. The same shape as AlertsSignedBody in src/alerts/message.ts.
 */
export interface AlertsLinkRequest {
  /** Wallet whose testnet positions to watch (on every chain alerts cover), checksummed. */
  address: string;
  /** link and threshold only: one of the AlertThreshold levels. */
  threshold?: number;
  /** The app's host the wallet signs on. */
  domain: string;
  /** The chain the wallet signed for (the app's, one of ALERTS_CHAIN_IDS); absent: 46630. */
  chainId?: number;
  /** From GET /v1/alerts/telegram/nonce, good for one request. */
  nonce: string;
  /** Unix seconds, the nonce's own expiry. */
  expires: number;
  /** The wallet's EIP-191 (personal_sign) signature over the message. */
  signature: string;
}

/** POST /v1/alerts/telegram/link response: open `url` in Telegram and press Start to subscribe. */
export interface AlertsLinkResponse {
  /** https://t.me/<bot>?start=<one-time token> */
  url: string;
  /** When the token expires (unix ms), 15 minutes after it was issued. */
  expiresAt: number;
}
