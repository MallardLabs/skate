import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  maxUint256,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { mirrorRouterAbi, poolManagerAbi, tokenAbi, universalRouterAbi, v4QuoterAbi, vaultAbi } from "./abis";
import type { PoolKey, SkateDeployment, SkateMarket } from "./deployments";
import { BPS, ORACLE_PRICE_SCALE } from "./math";

/**
 * Swaps go through Uniswap v4 pools via UniversalRouter 2.1.1, the same contracts on Robinhood Chain testnet and
 * mainnet. A bundle sends the input tokens to the router, then calls `execute`. A swap is a V4_SWAP command, then a
 * SWEEP:
 *   SETTLE(tokenIn, exactly what was sent) → SWAP_EXACT_IN_SINGLE(open delta) → TAKE(tokenOut, all, → payer),
 *   SWEEP(tokenIn, all the router holds, → payer)
 * The settle names the amount rather than the router's balance: anything else parked in the router (anyone can send it
 * tokens) would otherwise be sold into the swap. On a buy it would push the fill past the account's premium ceiling
 * (2026-10-29 S-01); on a sale it isn't free proceeds either, since V4Router holds the hop's average price on everything
 * settled to `minHopPriceX36`, and enough parked collateral drags that average under the floor and reverts the sale
 * (2026-10-29 final F-02). The sweep hands back whatever input is left (the payer sent more than planned, e.g. after a
 * fee cut, or someone's donation) rather than leave it for anyone to sweep. Only a whole account close settles the
 * router's balance (maxUint256): the account decides how much it sells when the close lands (a trim landing first
 * shrinks it), so its bound is per unit, and the app sweeps the router's collateral to the wallet before sending it
 * (sweepRouterTx).
 * Three on-chain guards bound what a sandwich or a stale transaction can cost:
 *   - amountOutMinimum: the higher of the plan's own minimum (quote less slippage, or the oracle-sized target) and the
 *     oracle limit on the amount sold, so a pool pushed before quoting can't loosen it,
 *   - minHopPriceX36: the same oracle limit per unit sold (output raw / input raw × 1e36, the average fill price),
 *   - deadline: the router reverts once it has passed, so a held-back transaction can't be mined later.
 * The router reverts with V4TooLittleReceived, V4TooLittleReceivedPerHopSingle or TransactionDeadlinePassed.
 *
 * A vault market (spUSDG) has no pool: its collateral is an ERC-4626 vault on the loan token, bought and sold at the
 * vault's own rate through SkateVaultRouter (account.ts `vaultLeg`). Its PoolKey is a placeholder with fee and tick
 * spacing 0, and `marketQuoter` quotes it with the vault's preview functions.
 */

/** UniversalRouter command and v4 router action ids (universal-router Commands.sol, v4-periphery Actions.sol). */
const V4_SWAP = 0x10;
const SETTLE = 0x0b;
const SWAP_EXACT_IN_SINGLE = 0x06;
const TAKE = 0x0e;
const SWEEP = 0x04;
/** ActionConstants: "the contract's whole balance" and "the open delta". */
const CONTRACT_BALANCE = 1n << 255n;
const OPEN_DELTA = 0n;

/** Default slippage limit against the quote. */
export const DEFAULT_SLIPPAGE_BPS = 30;
/**
 * Default cap on how far a quote may be below the oracle value (LP fee + price impact + any manipulation), in bps.
 * Above it planning refuses, and the same bound (plus slippage) is the on-chain price floor.
 */
export const DEFAULT_MAX_ORACLE_DEVIATION_BPS = 150;
/** Default lifetime of a signed swap: long enough to confirm in a wallet, short enough not to be held for later. */
export const DEFAULT_DEADLINE_SECONDS = 600;
/**
 * The most a skate9 account lets a swap fill below the oracle value, whatever it's asked (SkateAccountFactory):
 * buying collateral, and selling it (an exit, wide enough for a weekend price gap).
 */
export const MAX_BUY_TOLERANCE_BPS = 500;
export const MAX_SELL_TOLERANCE_BPS = 2_000;

const POOL_KEY_COMPONENTS = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

const EXACT_INPUT_SINGLE = [
  {
    type: "tuple",
    components: [
      { name: "poolKey", type: "tuple", components: POOL_KEY_COMPONENTS },
      { name: "zeroForOne", type: "bool" },
      { name: "amountIn", type: "uint128" },
      { name: "amountOutMinimum", type: "uint128" },
      { name: "minHopPriceX36", type: "uint256" },
      { name: "hookData", type: "bytes" },
    ],
  },
] as const;

const lower = (a: Address) => a.toLowerCase();

/** Whether selling `tokenIn` in `pool` is a currency0 → currency1 swap. */
export function isZeroForOne(pool: PoolKey, tokenIn: Address): boolean {
  if (lower(tokenIn) === lower(pool.currency0)) return true;
  if (lower(tokenIn) === lower(pool.currency1)) return false;
  throw new Error(`Token ${tokenIn} is not in the pool`);
}

export interface SwapBounds {
  /** Absolute minimum output. */
  minAmountOut: bigint;
  /** Minimum output per unit of input, raw units scaled 1e36: the oracle floor. 0 disables it (bundles refuse 0). */
  minPriceX36: bigint;
  /** Unix seconds after which the router refuses to execute. */
  deadline: bigint;
}

/**
 * UniversalRouter.execute calldata that sells `amountIn` of `tokenIn` in `pool`, exactly what the payer sent the router,
 * sends the output to `recipient`, then sweeps whatever `tokenIn` the router still holds to `refundTo` (default
 * `recipient`). maxUint256 sells the router's whole balance instead, with nothing left to sweep: only for a whole
 * account close, whose amount the account decides when it lands. Whatever else is parked in the router is sold with
 * it and counts toward the hop's per-unit floor, which it can drag under (sweep the router first: sweepRouterTx).
 */
export function encodeRouterSwap(
  pool: PoolKey,
  tokenIn: Address,
  recipient: Address,
  b: SwapBounds,
  amountIn: bigint,
  refundTo: Address = recipient,
): Hex {
  if (amountIn <= 0n) throw new Error("Swap has no amount");
  const whole = amountIn === maxUint256;
  const settle = whole ? CONTRACT_BALANCE : amountIn;
  const zeroForOne = isZeroForOne(pool, tokenIn);
  const currencyIn = zeroForOne ? pool.currency0 : pool.currency1;
  const currencyOut = zeroForOne ? pool.currency1 : pool.currency0;

  const actions = `0x${[SETTLE, SWAP_EXACT_IN_SINGLE, TAKE].map((a) => a.toString(16).padStart(2, "0")).join("")}` as Hex;
  const params: Hex[] = [
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bool" }], [currencyIn, settle, false]),
    encodeAbiParameters(EXACT_INPUT_SINGLE, [
      {
        poolKey: pool,
        zeroForOne,
        amountIn: OPEN_DELTA,
        amountOutMinimum: b.minAmountOut,
        minHopPriceX36: b.minPriceX36,
        hookData: "0x",
      },
    ]),
    encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [currencyOut, recipient, OPEN_DELTA]),
  ];
  const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, params]);
  if (whole) {
    return encodeFunctionData({ abi: universalRouterAbi, functionName: "execute", args: [`0x${V4_SWAP.toString(16)}`, [input], b.deadline] });
  }
  // SWEEP(token, recipient, amountMin): the router's whole balance of the token, none required.
  const sweep = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [currencyIn, refundTo, 0n]);
  const commands = `0x${[V4_SWAP, SWEEP].map((c) => c.toString(16).padStart(2, "0")).join("")}` as Hex;
  return encodeFunctionData({ abi: universalRouterAbi, functionName: "execute", args: [commands, [input, sweep], b.deadline] });
}

/* QUOTES */

/** Swap pricing source. Uniswap's V4Quoter in production; tests can pass a fake. */
export interface Quoter {
  /** Output for an exact input. */
  quote(pool: PoolKey, tokenIn: Address, amountIn: bigint): Promise<bigint>;
  /** Input needed for an exact output. */
  quoteIn(pool: PoolKey, tokenIn: Address, amountOut: bigint): Promise<bigint>;
}

/** A vault market's placeholder PoolKey: no real v4 pool has tick spacing 0. */
export const isVaultPool = (pool: PoolKey): boolean => pool.tickSpacing === 0;

/**
 * A sale the vault can't pay right now. Spark's vault pays out only the USDG it holds idle (the rest is deployed), and
 * redeeming past that reverts "SparkVault/insufficient-liquidity". Closing by repaying from the wallet needs no sale;
 * a smaller sale, up to `maxShares` (worth `maxAssets`), still goes through.
 */
export class VaultLiquidityError extends Error {
  constructor(
    public readonly idle: bigint,
    public readonly needed: bigint,
    /** The largest sale the vault can pay now (see readVaultSaleCapacity), in its shares. */
    public readonly maxShares = 0n,
    /** What `maxShares` sells for, in the loan token. */
    public readonly maxAssets = 0n,
  ) {
    super("The vault is short of USDG right now. Close by repaying from your wallet.");
    this.name = "VaultLiquidityError";
  }
}

/** How far below the vault's idle USDG a sale is sized, so the share rate and other withdrawals can move first. */
export const VAULT_SALE_HEADROOM_BPS = 10;

export interface VaultSaleCapacity {
  /** The loan token the vault holds idle. */
  idle: bigint;
  /** The most of the vault's shares a sale can sell now. */
  shares: bigint;
  /** What `shares` sells for. */
  assets: bigint;
}

/**
 * The largest sale of `vault`'s shares it can pay right now: shares worth its idle `loanToken` less headroom
 * (convertToShares rounds down). Not maxRedeem: an account's shares sit in Morpho, so maxRedeem(account) is 0.
 */
export async function readVaultSaleCapacity(
  client: PublicClient,
  loanToken: Address,
  vault: Address,
  /** The vault's idle `loanToken`, when already read. */
  idle?: bigint,
): Promise<VaultSaleCapacity> {
  const held = idle ?? (await client.readContract({ address: loanToken, abi: tokenAbi, functionName: "balanceOf", args: [vault] }));
  const assets = held - (held * BigInt(VAULT_SALE_HEADROOM_BPS) + BPS - 1n) / BPS;
  if (assets <= 0n) return { idle: held, shares: 0n, assets: 0n };
  const shares = await client.readContract({ address: vault, abi: vaultAbi, functionName: "convertToShares", args: [assets] });
  return { idle: held, shares, assets };
}

/**
 * Quotes for buying and selling a vault's shares at its own rate, as SkateVaultRouter deposits and redeems: the vault is
 * whichever of the pool's currencies isn't `loanToken`. Buying shares is previewDeposit (exact in) or previewMint (exact
 * out). Selling them is convertToAssets (what previewRedeem returns) or previewWithdraw, after checking the vault holds
 * that much idle: a sale it can't pay throws VaultLiquidityError rather than a revert, carrying the largest sale it can.
 */
export function vaultQuoter(client: PublicClient, loanToken: Address): Quoter {
  const vaultOf = (pool: PoolKey) => (lower(pool.currency0) === lower(loanToken) ? pool.currency1 : pool.currency0);
  const read = (address: Address, functionName: "previewDeposit" | "previewMint" | "previewWithdraw" | "convertToAssets", amount: bigint) =>
    client.readContract({ address, abi: vaultAbi, functionName, args: [amount] });
  const idle = (vault: Address) => client.readContract({ address: loanToken, abi: tokenAbi, functionName: "balanceOf", args: [vault] });
  const paid = async (vault: Address, assets: bigint) => {
    const held = await idle(vault);
    if (held >= assets) return;
    const most = await readVaultSaleCapacity(client, loanToken, vault, held);
    throw new VaultLiquidityError(held, assets, most.shares, most.assets);
  };
  return {
    quote: async (pool, tokenIn, amountIn) => {
      if (amountIn === 0n) return 0n;
      const vault = vaultOf(pool);
      if (lower(tokenIn) !== lower(vault)) return read(vault, "previewDeposit", amountIn);
      const assets = await read(vault, "convertToAssets", amountIn);
      await paid(vault, assets);
      return assets;
    },
    quoteIn: async (pool, tokenIn, amountOut) => {
      if (amountOut === 0n) return 0n;
      const vault = vaultOf(pool);
      if (lower(tokenIn) !== lower(vault)) return read(vault, "previewMint", amountOut);
      await paid(vault, amountOut);
      return read(vault, "previewWithdraw", amountOut);
    },
  };
}

/**
 * Quotes for any of the deployment's markets: the vault's own rate for a vault market (see `isVaultPool`), the mirror
 * router on a mirror deployment (mainnet's aggregator prices), Uniswap's V4Quoter for the rest. Use it wherever a plan
 * may be for any market.
 */
export function marketQuoter(client: PublicClient, d: Pick<SkateDeployment, "uniswap" | "usdg" | "mirrorRouter">): Quoter {
  const pools = d.mirrorRouter ? mirrorRouterQuoter(client, d.mirrorRouter) : uniswapQuoter(client, d);
  const vaults = vaultQuoter(client, d.usdg);
  return {
    quote: (pool, tokenIn, amountIn) => (isVaultPool(pool) ? vaults : pools).quote(pool, tokenIn, amountIn),
    quoteIn: (pool, tokenIn, amountOut) => (isVaultPool(pool) ? vaults : pools).quoteIn(pool, tokenIn, amountOut),
  };
}

/**
 * Quotes from a mirror deployment's SkateMirrorRouter (eth_call), which prices a market's collateral against the loan
 * token as mainnet's aggregators do: the pool key only names the two tokens.
 */
export function mirrorRouterQuoter(client: PublicClient, router: Address): Quoter {
  const other = (pool: PoolKey, tokenIn: Address) => (isZeroForOne(pool, tokenIn) ? pool.currency1 : pool.currency0);
  const call = (functionName: "quote" | "quoteIn", pool: PoolKey, tokenIn: Address, amount: bigint) =>
    amount === 0n
      ? Promise.resolve(0n)
      : client.readContract({ address: router, abi: mirrorRouterAbi, functionName, args: [tokenIn, other(pool, tokenIn), amount] });
  return {
    quote: (pool, tokenIn, amountIn) => call("quote", pool, tokenIn, amountIn),
    quoteIn: (pool, tokenIn, amountOut) => call("quoteIn", pool, tokenIn, amountOut),
  };
}

/** Quotes from Uniswap's V4Quoter (eth_call; nothing is sent). */
export function uniswapQuoter(client: PublicClient, d: Pick<SkateDeployment, "uniswap">): Quoter {
  const call = async (functionName: "quoteExactInputSingle" | "quoteExactOutputSingle", pool: PoolKey, tokenIn: Address, amount: bigint) => {
    if (amount === 0n) return 0n;
    const { result } = await client.simulateContract({
      address: d.uniswap.v4Quoter,
      abi: v4QuoterAbi,
      functionName,
      args: [{ poolKey: pool, zeroForOne: isZeroForOne(pool, tokenIn), exactAmount: amount, hookData: "0x" }],
    });
    return result[0];
  };
  return {
    quote: (pool, tokenIn, amountIn) => call("quoteExactInputSingle", pool, tokenIn, amountIn),
    quoteIn: (pool, tokenIn, amountOut) => call("quoteExactOutputSingle", pool, tokenIn, amountOut),
  };
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Skate only swaps through the market's own hookless collateral/USDG pool. A hook could take a cut of every fill, and
 * a key with other tokens would sell the wrong asset. Bundles call this before encoding a swap.
 */
export function assertSkatePool(market: SkateMarket): void {
  const { pool } = market;
  if (market.vault || isVaultPool(pool)) throw new Error(`${market.symbol} has no pool: it goes through its vault`);
  const coll = lower(market.collateral.address);
  const loan = lower(market.loan.address);
  const sorted = BigInt(pool.currency0) < BigInt(pool.currency1);
  const pair = new Set([lower(pool.currency0), lower(pool.currency1)]);
  const tokens =
    pair.has(coll) &&
    pair.has(loan) &&
    coll === lower(market.params.collateralToken) &&
    loan === lower(market.params.loanToken);
  if (!sorted || !tokens) throw new Error(`${market.symbol} pool doesn't match the market's tokens`);
  if (lower(pool.hooks) !== ZERO_ADDRESS) throw new Error(`${market.symbol} pool has a hook`);
}

/* POOL STATE */

export const poolId = (p: PoolKey): Hex =>
  keccak256(
    encodeAbiParameters(POOL_KEY_COMPONENTS.map((c) => ({ type: c.type })), [
      p.currency0,
      p.currency1,
      p.fee,
      p.tickSpacing,
      p.hooks,
    ]),
  );

/** PoolManager storage slot of a pool's slot0 (v4-core StateLibrary: keccak256(poolId, POOLS_SLOT = 6)). */
const slot0Slot = (p: PoolKey): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId(p), 6n]));

/** The pool's current sqrtPriceX96 (0 if the pool doesn't exist), at `blockNumber` when given. */
export async function readPoolSqrtPrice(
  client: PublicClient,
  d: Pick<SkateDeployment, "uniswap">,
  pool: PoolKey,
  blockNumber?: bigint,
): Promise<bigint> {
  const word = await client.readContract({
    address: d.uniswap.poolManager,
    abi: poolManagerAbi,
    functionName: "extsload",
    args: [slot0Slot(pool)],
    ...(blockNumber !== undefined && { blockNumber }),
  });
  return BigInt(word) & ((1n << 160n) - 1n);
}

const Q192 = 1n << 192n;

/** A pool's sqrtPriceX96 as a Morpho-style price: loan raw units per collateral raw unit, scaled 1e36. */
export function sqrtPriceToOraclePrice(market: SkateMarket, sqrtPriceX96: bigint): bigint {
  if (sqrtPriceX96 === 0n) return 0n;
  const ratio = sqrtPriceX96 * sqrtPriceX96; // token1 per token0, X192
  const collateralIsToken0 = lower(market.pool.currency0) === lower(market.collateral.address);
  return collateralIsToken0 ? (ratio * ORACLE_PRICE_SCALE) / Q192 : (Q192 * ORACLE_PRICE_SCALE) / ratio;
}

/** |pool / oracle − 1| in bps. */
export function priceDeviationBps(poolPrice: bigint, oraclePrice: bigint): number {
  if (oraclePrice === 0n || poolPrice === 0n) return Number.POSITIVE_INFINITY;
  const diff = poolPrice > oraclePrice ? poolPrice - oraclePrice : oraclePrice - poolPrice;
  return Number((diff * BPS) / oraclePrice);
}

/* ORACLE BOUNDS */

/** Thrown at planning time when a quote is further below the oracle value than allowed. */
export class PriceDeviationError extends Error {
  constructor(
    readonly deviationBps: number,
    readonly maxBps: number,
  ) {
    super(
      `Pool price is ${(deviationBps / 100).toFixed(2)}% worse than the oracle (limit ${(maxBps / 100).toFixed(2)}%). ` +
        "Try a smaller amount or wait.",
    );
    this.name = "PriceDeviationError";
  }
}

/**
 * How much worse `actual` is than the oracle-fair amount, in bps (0 when it's better). `side` says whether `actual`
 * is something received (worse = lower) or paid (worse = higher).
 */
export function shortfallBps(fair: bigint, actual: bigint, side: "received" | "paid"): number {
  if (fair === 0n) return 0;
  const worse = side === "received" ? fair - actual : actual - fair;
  return worse > 0n ? Number((worse * BPS) / fair) : 0;
}

/**
 * Thrown at planning time when the price can't be used to add leverage (see `refuseWhenStale`): a feed past its max
 * age, or the account factory's open check said no: (`paused`) the collateral's issuer paused its price for a corporate
 * action, (`pool`) the market's pool trades too far under the oracle, (`refused`) another refusal, or (`unknown`) the
 * check couldn't be read.
 */
export class StalePriceError extends Error {
  constructor(
    readonly symbol: string,
    readonly ageSeconds: number,
    readonly maxSeconds: number,
    action: "increase" | "reduce" = "increase",
    /** Why: the factory's open check's answer (OpenCheck), or "stale" for a price past its age. */
    readonly reason: "stale" | "paused" | "pool" | "refused" | "unknown" = "stale",
  ) {
    super(stalePriceMessage(symbol, ageSeconds, action === "increase", reason));
    this.name = "StalePriceError";
  }
}

/** What StalePriceError says, in a few words: what's wrong, then when an add (`adding`) or a retry works again. */
function stalePriceMessage(symbol: string, ageSeconds: number, adding: boolean, reason: StalePriceError["reason"]): string {
  switch (reason) {
    case "unknown":
      return `Couldn't check ${symbol}'s price. Try again.`;
    case "pool":
      return `${symbol}'s pool is far under its price. ${adding ? "Adding leverage resumes when it catches up." : "Try again when it catches up."}`;
    case "refused":
      return adding ? `${symbol} isn't taking new money right now. Try again later.` : `${symbol}'s price check refuses this right now. Try again later.`;
    case "paused":
      return `${symbol} price is paused by its issuer. ${adding ? "Adding leverage resumes when it's back." : "Try again when it's back."}`;
    default:
      return `${symbol} price hasn't updated for ${fmtAge(ageSeconds)}. ${adding ? "Adding leverage resumes when it does." : "Try again when it does."}`;
  }
}

function fmtAge(s: number): string {
  if (s < 3_600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 172_800) return `${Math.round(s / 3_600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

export function assertWithinOracle(fair: bigint, actual: bigint, side: "received" | "paid", maxBps: number): number {
  const bps = shortfallBps(fair, actual, side);
  if (bps > maxBps) throw new PriceDeviationError(bps, maxBps);
  return bps;
}

/**
 * On-chain oracle floor for a swap, as V4Router's minHopPriceX36 (output raw units per input raw unit, 1e36): the
 * oracle price less `toleranceBps`. Selling collateral the oracle rate is the Morpho price itself; buying it, its
 * inverse. Never 0, since the router skips a 0 floor.
 */
export function oracleFloorX36(oraclePrice: bigint, direction: "sellCollateral" | "buyCollateral", toleranceBps: number): bigint {
  if (oraclePrice <= 0n) throw new Error("No oracle price");
  const fair = direction === "sellCollateral" ? oraclePrice : (ORACLE_PRICE_SCALE * ORACLE_PRICE_SCALE) / oraclePrice;
  const keep = BPS - BigInt(Math.min(Math.max(Math.ceil(toleranceBps), 0), 9_999));
  const floor = (fair * keep) / BPS;
  if (floor === 0n) throw new Error("Oracle price out of range");
  return floor;
}

/** What `amountIn` is worth in the output token at the oracle price (rounded down). */
export function oracleAmountOut(amountIn: bigint, oraclePrice: bigint, direction: "sellCollateral" | "buyCollateral"): bigint {
  if (oraclePrice <= 0n) throw new Error("No oracle price");
  return direction === "sellCollateral"
    ? (amountIn * oraclePrice) / ORACLE_PRICE_SCALE
    : (amountIn * ORACLE_PRICE_SCALE) / oraclePrice;
}

/**
 * The least output the router may return for `amountIn` under the oracle floor: amountIn × floor, rounded up, so an
 * output at this minimum also clears minHopPriceX36 and anything below it fails both.
 */
export function oracleMinOut(
  amountIn: bigint,
  oraclePrice: bigint,
  direction: "sellCollateral" | "buyCollateral",
  toleranceBps: number,
): bigint {
  const floor = oracleFloorX36(oraclePrice, direction, toleranceBps);
  return (amountIn * floor + ORACLE_PRICE_SCALE - 1n) / ORACLE_PRICE_SCALE;
}
