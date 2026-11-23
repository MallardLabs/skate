import { type Address, type Hex } from "viem";
import type { AccountVersion } from "./abis";
import { rawDeployments } from "./deployments.generated";

export { robinhoodTestnet, robinhoodMainnet, baseSepolia, localAnvil, skateChains } from "./chains";

/** One market as written by scripts/sync-deployments.mjs. lltv is a WAD integer string. */
export interface RawMarket {
  /** The collateral's symbol. Several markets may share it (one per curator). */
  symbol: string;
  /** The market's key in its deployment file, unique there. Absent: the symbol (every market before v12). */
  key?: string;
  /** Who curates the market, for display ("Galaxy", "Thesis"). Absent: no curator named. */
  curator?: string;
  id: string;
  collateralToken: string;
  collateralDecimals: number;
  feed: string;
  oracle: string;
  lltv: string;
  /** The market's collateral/USDG Uniswap v4 pool (no hooks on Skate's pools). All zero for a vault market. */
  poolFee: number;
  poolTickSpacing: number;
  poolHooks: string;
  /** True when the collateral is an ERC-4626 vault on the loan token (spUSDG): it has no feed and no pool. */
  vault?: boolean;
  /** The market's Morpho PreLiquidation (trim) contract the deployment vetted; null (or zero) without one. */
  preLiquidation?: string | null;
  /** A Base mirror market's collateral is a B20 token (Base's native standard, as Coinbase's stocks are). */
  b20?: boolean;
  /** A mirror market's source on its mainnet (the deployment's mirrorChainId): Morpho market, feed and token. */
  mirrorMarketId?: string | null;
  mirrorFeed?: string | null;
  mirrorToken?: string | null;
}

/** An account factory older than the previous one, whose accounts may still hold positions. */
export interface RawAccountFactory {
  factory: string;
  implementation: string;
  version: AccountVersion;
}

/** Shape written by scripts/sync-deployments.mjs. */
export interface RawDeployment {
  chainId: number;
  deployedAtBlock: number;
  morpho: string;
  adaptiveCurveIrm: string;
  bundler3: string;
  generalAdapter1: string;
  poolManager: string;
  v4Quoter: string;
  universalRouter: string;
  /** Testnet-only: SkateMarketMaker, which seeds the pools and arbitrages them back to the oracle. */
  marketMaker: string | null;
  usdg: string;
  usdgFeed: string;
  keeper: string;
  /** SkateAccountFactory and its account implementation; null before script/DeployAccounts.s.sol has run. */
  accountFactory?: string | null;
  accountImplementation?: string | null;
  /** The account version `accountFactory` replaced, whose accounts' positions can move in (null if none). */
  previousAccountFactory?: string | null;
  previousAccountImplementation?: string | null;
  /** v12: the moves module (SkateAccountMoves) the current accounts reach through their fallback. Absent: none. */
  accountMoves?: string | null;
  /** The account versions of accountFactory (absent: 8) and previousAccountFactory (absent: 7.1). */
  accountVersion?: AccountVersion | null;
  previousAccountVersion?: AccountVersion | null;
  /** Factories older than the previous one that may still hold positions, newest first. */
  olderAccountFactories?: RawAccountFactory[];
  /** SkateVaultRouter, which skate9 accounts buy and sell vault collateral through; null before the first vault market. */
  vaultRouter?: string | null;
  /**
   * True when `vaultRouter` pulls what an account approved it for (the 2026-10-29 final pull router): v11 accounts pay it
   * by approval. Absent: it only takes prefunded input, as every account before v11 pays it.
   */
  vaultRouterPull?: boolean | null;
  /** The loan token's symbol (absent: USDG). `usdg` and `usdgFeed` hold the loan token and its feed whatever it is. */
  loanSymbol?: string | null;
  /** The loan token's decimals (absent: 6, as USDG and Base's USDC have). */
  loanDecimals?: number | null;
  /** SkateFaucet, which hands out tokens with no faucet of their own (the Base mirror's B20 stocks); null if none. */
  faucet?: string | null;
  /** "mirror": the markets' IRM charges a rate the keeper copies from mainnet (SkateMirrorIrm). Absent: adaptive. */
  irmKind?: "adaptive" | "mirror" | null;
  /**
   * SkateMirrorRouter: on a mirror deployment, where every non-vault market trades, at mainnet's aggregator prices (null:
   * the markets' Uniswap pools).
   */
  mirrorRouter?: string | null;
  /** A mirror deployment's mainnet: chain, Morpho and the loan token's USD feed there. */
  mirrorChainId?: number | null;
  mirrorMorpho?: string | null;
  mirrorLoanFeed?: string | null;
  markets: RawMarket[];
}

export interface MarketParams {
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  lltv: bigint;
}

/** Uniswap v4 PoolKey. currency0 is the numerically lower token address. */
export interface PoolKey {
  currency0: Address;
  currency1: Address;
  /** LP fee in hundredths of a bip (500 = 0.05%). */
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface SkateMarket {
  /**
   * The collateral's symbol (e.g. "NVDA"). Not unique from v12: several curators' markets can take the same
   * collateral. Name a market by `key`.
   */
  symbol: string;
  /**
   * The market's key, unique within its deployment (e.g. "NVDA", "NVDA-galaxy"): what URLs, settings and getMarket
   * name it by. Every market from a deployment file has one (the symbol when the file gives none); a hand-made market
   * may leave it out, and marketKey then gives the symbol.
   */
  key?: string;
  /** Who curates the market, for display ("Galaxy", "Thesis"). Absent or null: no curator named. */
  curator?: string | null;
  id: Hex;
  params: MarketParams;
  /** The collateral token; `feed` is the zero address for a vault market. */
  collateral: { address: Address; symbol: string; decimals: number; feed: Address };
  /** The loan token: USDG on Robinhood Chain, USDC on Base, both with 6 decimals (the deployment's loanDecimals). */
  loan: { address: Address; symbol: string; decimals: number; feed: Address };
  /**
   * The Uniswap v4 pool every loop swaps through. A vault market has none: its key has fee and tick spacing 0 (which no
   * real v4 pool has), and quotes and legs go to the vault instead (see `vault`).
   */
  pool: PoolKey;
  /**
   * True when the collateral is an ERC-4626 vault on the loan token, as Spark's spUSDG is on USDG: loops deposit into
   * and redeem from it through the deployment's vault router, at the vault's own rate, priced by an oracle that reads the
   * vault (no feed).
   */
  vault: boolean;
  /**
   * The Morpho PreLiquidation contract the deployment pins for this market's trims (null or absent: none). Anything
   * that leads to a signature trusts a factory's trimmerFor answer only when it is this address.
   */
  preLiquidation?: Address | null;
  /** The collateral is a B20 token (Base's native standard). Absent: not one. */
  b20?: boolean;
  /** A mirror market's source: the mainnet Morpho market, feed and token it copies. Absent or null: not a mirror. */
  mirror?: { marketId: Hex; feed: Address; token: Address } | null;
}

/** One skate9 account version: its factory, the implementation its accounts clone, and the version number. */
export interface AccountsDeployment {
  factory: Address;
  implementation: Address;
  version: AccountVersion;
  /** v12: the moves module the accounts delegate migrate and migrateMarket to. Absent: none recorded. */
  moves?: Address | null;
}

/** Robinhood Chain's Uniswap v4 deployment (official on testnet and mainnet, same addresses on both). */
export interface UniswapDeployment {
  poolManager: Address;
  v4Quoter: Address;
  /** UniversalRouter 2.1.1: the bundles pay it, then call execute(V4_SWAP) with a deadline and price floors. */
  universalRouter: Address;
}

export interface SkateDeployment {
  chainId: number;
  deployedAtBlock: number;
  morpho: Address;
  irm: Address;
  bundler3: Address;
  generalAdapter1: Address;
  uniswap: UniswapDeployment;
  /** Testnet-only market maker; null on mainnet, where real LPs and arbitrageurs keep pools at the market price. */
  marketMaker: Address | null;
  usdg: Address;
  /**
   * skate9 accounts: positions opened after the factory exists live in a per-wallet account contract (see
   * account.ts). Null on deployments without one, where the wallet itself is the Morpho borrower.
   */
  accounts: AccountsDeployment | null;
  /**
   * The skate9 account version `accounts` replaced. Its owners move their positions into the new account: the old
   * account authorizes the new one (authorizeSuccessor), then the new one migrates each market in. Null if none.
   */
  previousAccounts: AccountsDeployment | null;
  /**
   * Account versions older than `previousAccounts` whose accounts may still hold positions, newest first. Read them so
   * no position goes unseen (holders.ts); the app can't act through them.
   */
  olderAccounts: AccountsDeployment[];
  /** SkateVaultRouter, which accounts buy and sell vault markets' collateral through; null without vault markets. */
  vaultRouter: Address | null;
  /**
   * Whether `vaultRouter` pulls what an account approved it for: then v11 accounts pay it by approval, so a whole Earn
   * close sells exactly what the account sold and nothing parked in the router (vaultLeg). Absent: false.
   */
  vaultRouterPull?: boolean;
  /** The loan token's symbol (USDG, or USDC on Base). Absent: USDG. */
  loanSymbol?: string;
  /** SkateFaucet for tokens with no faucet of their own. Absent or null: none. */
  faucet?: Address | null;
  /** How the markets' IRM sets rates: Morpho's AdaptiveCurveIrm, or a rate the keeper copies from mainnet. Absent: adaptive. */
  irmKind?: "adaptive" | "mirror";
  /** For a mirror deployment, the mainnet it copies: chain, Morpho and the loan token's USD feed. Absent or null: none. */
  mirror?: { chainId: number; morpho: Address; loanFeed: Address } | null;
  /**
   * SkateMirrorRouter, which stands in for mainnet's aggregators on a mirror deployment: every non-vault market's swaps
   * and quotes go to it instead of the market's Uniswap pool. Absent or null: none.
   */
  mirrorRouter?: Address | null;
  markets: SkateMarket[];
}

/** PoolKey for the collateral/loan pool: currencies sorted by address. */
export function poolKeyFor(collateral: Address, loan: Address, fee: number, tickSpacing: number, hooks: Address): PoolKey {
  const collateralFirst = BigInt(collateral) < BigInt(loan);
  return {
    currency0: collateralFirst ? collateral : loan,
    currency1: collateralFirst ? loan : collateral,
    fee,
    tickSpacing,
    hooks,
  };
}

/** The loan token's decimals when a deployment file doesn't say: USDG's and Base USDC's. */
const DEFAULT_LOAN_DECIMALS = 6;

/** Builds a market from its raw config (also used for the dev-only LAB market). */
export function toMarket(
  r: Pick<RawDeployment, "usdg" | "usdgFeed" | "adaptiveCurveIrm" | "loanSymbol" | "loanDecimals">,
  m: RawMarket,
): SkateMarket {
  const a = (x: string) => x as Address;
  return {
    symbol: m.symbol,
    key: m.key ?? m.symbol,
    ...(m.curator && { curator: m.curator }),
    id: m.id as Hex,
    params: {
      loanToken: a(r.usdg),
      collateralToken: a(m.collateralToken),
      oracle: a(m.oracle),
      irm: a(r.adaptiveCurveIrm),
      lltv: BigInt(m.lltv),
    },
    collateral: { address: a(m.collateralToken), symbol: m.symbol, decimals: m.collateralDecimals, feed: a(m.feed) },
    loan: { address: a(r.usdg), symbol: r.loanSymbol ?? "USDG", decimals: r.loanDecimals ?? DEFAULT_LOAN_DECIMALS, feed: a(r.usdgFeed) },
    pool: poolKeyFor(a(m.collateralToken), a(r.usdg), m.poolFee, m.poolTickSpacing, a(m.poolHooks)),
    vault: !!m.vault,
    // The deploy scripts write the zero address for a market without trims.
    preLiquidation: m.preLiquidation && BigInt(m.preLiquidation) !== 0n ? a(m.preLiquidation) : null,
    b20: !!m.b20,
    mirror:
      m.mirrorMarketId && m.mirrorFeed && m.mirrorToken
        ? { marketId: m.mirrorMarketId as Hex, feed: a(m.mirrorFeed), token: a(m.mirrorToken) }
        : null,
  };
}

/** Versions a deployment file leaves out: it named versions from account v9 on. */
const DEFAULT_ACCOUNT_VERSION = 8;
const DEFAULT_PREVIOUS_ACCOUNT_VERSION = 7.1;

function toDeployment(r: RawDeployment): SkateDeployment {
  const a = (x: string) => x as Address;
  return {
    chainId: r.chainId,
    deployedAtBlock: r.deployedAtBlock,
    morpho: a(r.morpho),
    irm: a(r.adaptiveCurveIrm),
    bundler3: a(r.bundler3),
    generalAdapter1: a(r.generalAdapter1),
    uniswap: { poolManager: a(r.poolManager), v4Quoter: a(r.v4Quoter), universalRouter: a(r.universalRouter) },
    marketMaker: r.marketMaker ? a(r.marketMaker) : null,
    usdg: a(r.usdg),
    accounts:
      r.accountFactory && r.accountImplementation
        ? {
            factory: a(r.accountFactory),
            implementation: a(r.accountImplementation),
            version: r.accountVersion ?? DEFAULT_ACCOUNT_VERSION,
            ...(r.accountMoves && { moves: a(r.accountMoves) }),
          }
        : null,
    previousAccounts:
      r.previousAccountFactory && r.previousAccountImplementation
        ? {
            factory: a(r.previousAccountFactory),
            implementation: a(r.previousAccountImplementation),
            version: r.previousAccountVersion ?? DEFAULT_PREVIOUS_ACCOUNT_VERSION,
          }
        : null,
    olderAccounts: (r.olderAccountFactories ?? []).map((f) => ({
      factory: a(f.factory),
      implementation: a(f.implementation),
      version: f.version,
    })),
    vaultRouter: r.vaultRouter ? a(r.vaultRouter) : null,
    vaultRouterPull: !!r.vaultRouterPull,
    loanSymbol: r.loanSymbol ?? "USDG",
    faucet: r.faucet ? a(r.faucet) : null,
    mirrorRouter: r.mirrorRouter ? a(r.mirrorRouter) : null,
    irmKind: r.irmKind ?? "adaptive",
    mirror:
      r.mirrorChainId && r.mirrorMorpho && r.mirrorLoanFeed
        ? { chainId: r.mirrorChainId, morpho: a(r.mirrorMorpho), loanFeed: a(r.mirrorLoanFeed) }
        : null,
    markets: r.markets.map((m) => toMarket(r, m)),
  };
}

export const deployments: Record<number, SkateDeployment> = Object.fromEntries(
  rawDeployments.map((r) => [r.chainId, toDeployment(r)]),
);

export function getDeployment(chainId: number): SkateDeployment {
  const d = deployments[chainId];
  if (!d) throw new Error(`Skate is not deployed on chain ${chainId}`);
  return d;
}

/** A market's key: its own, or its symbol for a hand-made market without one. */
export const marketKey = (m: Pick<SkateMarket, "key" | "symbol">): string => m.key ?? m.symbol;

/** A market's name for display: the collateral's symbol, with its curator when it has one ("NVDA Galaxy"). */
export const marketLabel = (m: Pick<SkateMarket, "symbol" | "curator">): string => (m.curator ? `${m.symbol} ${m.curator}` : m.symbol);

/** Thrown when a symbol names several markets (one per curator) and no market has it as its key. */
export class AmbiguousMarketError extends Error {
  constructor(
    readonly symbol: string,
    readonly keys: string[],
  ) {
    super(`${symbol} names several markets: use a key (${keys.join(", ")})`);
    this.name = "AmbiguousMarketError";
  }
}

/** The market with `key`, or null (case-insensitive). */
export function findMarket(d: Pick<SkateDeployment, "markets">, key: string): SkateMarket | null {
  const k = key.toLowerCase();
  return d.markets.find((x) => marketKey(x).toLowerCase() === k) ?? null;
}

/** The market with Morpho id `id`, or null. */
export function findMarketById(d: Pick<SkateDeployment, "markets">, id: string): SkateMarket | null {
  const k = id.toLowerCase();
  return d.markets.find((x) => x.id.toLowerCase() === k) ?? null;
}

/**
 * The market named `keyOrSymbol` (case-insensitive): the one whose key it is, else the only market on that collateral
 * symbol. A symbol several markets share, none of which has it as its key, throws AmbiguousMarketError. (Every market
 * before v12 has its symbol for its key, so a symbol lookup finds the same market it always did.)
 */
export function getMarket(d: Pick<SkateDeployment, "markets">, keyOrSymbol: string): SkateMarket {
  const byKey = findMarket(d, keyOrSymbol);
  if (byKey) return byKey;
  const s = keyOrSymbol.toLowerCase();
  const bySymbol = d.markets.filter((x) => x.symbol.toLowerCase() === s);
  if (bySymbol.length === 1) return bySymbol[0]!;
  if (bySymbol.length > 1) throw new AmbiguousMarketError(keyOrSymbol, bySymbol.map(marketKey));
  throw new Error(`Unknown market ${keyOrSymbol}`);
}

/** Whether two markets take the same collateral and loan token: a whole position can move between them (v12). */
export const samePair = (a: Pick<SkateMarket, "params">, b: Pick<SkateMarket, "params">): boolean =>
  a.params.collateralToken.toLowerCase() === b.params.collateralToken.toLowerCase() &&
  a.params.loanToken.toLowerCase() === b.params.loanToken.toLowerCase();

/**
 * The markets a position on `market` can move to (migrateMarket): the deployment's other markets with the same
 * collateral and loan token, in the deployment's order. Whether each is listed (open to a move in) is the factory's
 * answer: a snapshot's openCheck is "unlisted" when not. `market` may be one the deployment no longer lists.
 */
export function moveTargets(d: Pick<SkateDeployment, "markets">, market: Pick<SkateMarket, "id" | "params">): SkateMarket[] {
  return d.markets.filter((m) => m.id.toLowerCase() !== market.id.toLowerCase() && samePair(m, market));
}
