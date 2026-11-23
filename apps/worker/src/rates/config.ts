import { isHex, parseAbi, type Hex } from 'viem';
import type { Env } from '../env';

/** Robinhood Chain testnet, where Skate's markets and the rate keeper's borrow position live. */
export const RATES_CHAIN_ID = 46630;

/** Bounds on the rate keeper's moves. Each run moves each market at most once. */
export interface RateLimits {
  /** Never borrow utilization past this, so at least 5% of each market's USDG stays free for users. */
  maxUtilization: number;
  /** Move at most this share of a market's supply per run (the cron runs every minute). */
  maxStep: number;
  /** Leave a borrow APY within this of its target alone (0.0005 = 0.05 percentage points). */
  tolerance: number;
  /** Skip moves smaller than this share of supply. */
  minMove: number;
  /** Keep the keeper's own LTV under this share of the market's LLTV. */
  maxLtvOfLltv: number;
  /** With a ramp configured, ramp while the rate at target is more than this share under its goal. */
  rampBand: number;
  /** While ramping, leave utilization within this of the ramp level alone. */
  rampTolerance: number;
}

export const RATE_LIMITS: RateLimits = {
  maxUtilization: 0.95,
  maxStep: 0.1,
  tolerance: 0.0005,
  minMove: 0.0001,
  maxLtvOfLltv: 0.5,
  rampBand: 0.005,
  rampTolerance: 0.002,
};

/**
 * Target borrow APY (decimal) per market key (the SDK's marketKey: "NVDA", "NVDA-galaxy"). Every market from before
 * v12 has its symbol for its key, so a target set by symbol still names the one market it always did, and no other
 * market on the same collateral.
 */
export type RateTargets = Record<string, number>;

/**
 * RATE_TARGETS parsed: null when unset or empty (rate keeper off). Throws on malformed JSON or a target outside
 * (0, 1), so a typo shows up in /v1/keeper/status instead of silently steering a market somewhere odd.
 */
export function rateTargets(env: Env): RateTargets | null {
  const raw = env.RATE_TARGETS?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('RATE_TARGETS is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('RATE_TARGETS must be a JSON object of market key → borrow APY');
  }
  const bad = Object.entries(parsed).filter(([, v]) => typeof v !== 'number' || !(v > 0 && v < 1));
  if (bad.length) throw new Error(`RATE_TARGETS: APYs must be decimals between 0 and 1 (${bad.map(([k]) => k).join(', ')})`);
  return parsed as RateTargets;
}

/** RATE_RAMP_UTILIZATION, or null when unset, empty or outside (90%, 95%]. */
export function rampUtilization(env: Env): number | null {
  const s = env.RATE_RAMP_UTILIZATION?.trim();
  const n = s ? Number(s) : NaN;
  return n > 0.9 && n <= RATE_LIMITS.maxUtilization ? n : null;
}

/** A market's target by its key (marketKey), case-insensitively. Never by symbol: NVDA's target isn't NVDA-galaxy's. */
export function targetFor(targets: RateTargets, key: string): number | null {
  const k = Object.keys(targets).find((t) => t.toLowerCase() === key.toLowerCase());
  return k === undefined ? null : targets[k]!;
}

/**
 * Testnet markets that copy a Robinhood Chain mainnet Morpho market's supply and borrow (so AdaptiveCurveIrm's rate
 * follows its utilization), by market key: the mainnet market's id. The rate keeper's position stands in for mainnet's
 * lenders and borrowers there; testers' positions come on top, as on mainnet. A mirrored market has no rate target.
 */
export type RateMirrors = Record<string, Hex>;

/**
 * RATE_MIRRORS parsed, e.g. {"NVDA-galaxy":"0xf5ff…6e4c"}: {} when unset or empty. Throws on malformed JSON or an id
 * that isn't 32 bytes of hex, as rateTargets does.
 */
export function rateMirrors(env: Pick<Env, 'RATE_MIRRORS'>): RateMirrors {
  const raw = env.RATE_MIRRORS?.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('RATE_MIRRORS is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('RATE_MIRRORS must be a JSON object of market key → mainnet market id');
  }
  const bad = Object.entries(parsed).filter(([, v]) => typeof v !== 'string' || !isHex(v) || v.length !== 66);
  if (bad.length) throw new Error(`RATE_MIRRORS: ids must be 32-byte hex (${bad.map(([k]) => k).join(', ')})`);
  return parsed as RateMirrors;
}

/** The mainnet market a testnet market mirrors, by its key (case-insensitive); null when it mirrors none. */
export function mirrorFor(mirrors: RateMirrors, key: string): Hex | null {
  const k = Object.keys(mirrors).find((m) => m.toLowerCase() === key.toLowerCase());
  return k === undefined ? null : mirrors[k]!;
}

/**
 * The most a mirrored market's mainnet supply may be (whole loan tokens) for the keeper to copy it: past it, the read is
 * taken for a bad one. Robinhood Chain mainnet's curated NVDA markets held under $100k on 2026-11-06.
 */
export const MIRROR_MAX_SUPPLY = 10_000_000;

const MP = '(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)';

/** Morpho Blue's borrow and repay (the SDK's ABI covers what the app needs), and the mirror's supply side. */
export const MORPHO_RATES_ABI = parseAbi([
  `function borrow(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)`,
  `function repay(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)`,
  `function supply(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)`,
  `function withdraw(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)`,
  `function supplyCollateral(${MP} marketParams, uint256 assets, address onBehalf, bytes data)`,
]);

/** A testnet mock token (SkateMockToken): its minters, and their mint. */
export const MOCK_TOKEN_ABI = parseAbi(['function isMinter(address) view returns (bool)', 'function mint(address to, uint256 amount)']);

export const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
