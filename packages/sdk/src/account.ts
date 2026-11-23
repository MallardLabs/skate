import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  getContractAddress,
  keccak256,
  maxUint256,
  pad,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  accountAbi,
  accountAbiV71,
  accountAbiV8,
  accountFactoryAbi,
  mirrorRouterAbi,
  morphoAbi,
  tokenAbi,
  universalRouterAbi,
  vaultRouterAbi,
  type AccountVersion,
} from "./abis";
import type { DeleverageArgs, OpenArgs, RepayArgs, SignedAuthorization } from "./bundles";
import type { AccountsDeployment, MarketParams, SkateDeployment, SkateMarket } from "./deployments";
import { ORACLE_PRICE_SCALE } from "./math";
import { planRepayClose } from "./plan";
import type { AnyMarketSnapshot, UserPosition } from "./reads";
import { assertSkatePool, encodeRouterSwap, MAX_BUY_TOLERANCE_BPS, MAX_SELL_TOLERANCE_BPS, type SwapBounds } from "./swap";

/**
 * skate9 accounts (contracts/src/SkateAccount.sol). Each wallet gets one small contract, deployed by the factory at a
 * CREATE2 address, that is the Morpho borrower for every position opened through it. It calls Morpho directly, takes
 * skate9's fee on each trade (10 bps on longs, 1 bp on Earn: of what a buy puts in, of what a sale brings back, and of
 * collateral withdrawn, all in the same transaction), and runs each swap through an allowlisted router with
 * untrusted calldata: what arrives is checked against a minimum and the Morpho oracle on-chain, so a route can come
 * from Uniswap, an aggregator or an RFQ maker. Positions opened before the factory existed stay on the wallet and keep
 * using the Bundler3 bundles in bundles.ts.
 */

/** Where a position lives: on the wallet itself (legacy bundles) or in its skate9 account. */
export type Holder = { kind: "wallet"; address: Address } | AccountHolder;
export interface AccountHolder {
  kind: "account";
  address: Address;
  /** False until the first trade deploys it (that trade goes through the factory's createAndCall). */
  deployed: boolean;
  /** The wallet's account on the previous skate9 version: its positions are there to be moved to the current one. */
  previous?: boolean;
  /**
   * The account's version, which picks the ABI its calls are encoded with. Absent: the deployment's previous version
   * when `previous`, else its current one.
   */
  version?: AccountVersion;
}

/** The version of `holder`'s account (null for the wallet): its own, or the one the deployment gives it. */
export function holderVersion(d: SkateDeployment, holder: Holder): AccountVersion | null {
  if (holder.kind === "wallet") return null;
  if (holder.version !== undefined) return holder.version;
  const v = holder.previous ? d.previousAccounts?.version : d.accounts?.version;
  if (v === undefined) throw new Error("This deployment has no skate9 accounts");
  return v;
}

/** ERC-1167 minimal proxy creation code around `implementation` (OpenZeppelin Clones). */
const cloneInitCode = (implementation: Address): Hex =>
  concat(["0x3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, "0x5af43d82803e903d91602b57fd5bf3"]);

/** The account address for `owner`, deployed or not (the factory's accountOf, computed offline). */
export function predictAccount(accounts: Pick<AccountsDeployment, "factory" | "implementation">, owner: Address): Address {
  return getContractAddress({
    opcode: "CREATE2",
    from: accounts.factory,
    salt: pad(owner, { size: 32 }),
    bytecodeHash: keccak256(cloneInitCode(accounts.implementation)),
  });
}

/** The wallet's account on the previous skate9 version, if the deployment names one and it was ever deployed. */
export async function readPreviousAccount(client: PublicClient, d: SkateDeployment, owner: Address): Promise<Address | null> {
  if (!d.previousAccounts) return null;
  const address = predictAccount(d.previousAccounts, owner);
  const code = await client.getCode({ address });
  return code && code !== "0x" ? address : null;
}

/** The holder new positions go to: the wallet's account when the deployment has accounts, else the wallet. */
export async function readHolder(client: PublicClient, d: SkateDeployment, owner: Address): Promise<Holder> {
  if (!d.accounts) return { kind: "wallet", address: owner };
  const address = predictAccount(d.accounts, owner);
  const code = await client.getCode({ address });
  return { kind: "account", address, deployed: !!code && code !== "0x", version: d.accounts.version };
}

/** One route step for SkateAccount: an allowlisted router, how it's paid, and the call. */
export interface SwapLeg {
  /** Allowlisted router the account calls. */
  target: Address;
  /** Allowlisted approval target, often the router itself (ignored when prefunding). */
  spender: Address;
  /** true: the account transfers the input to `target` first. false: it approves exactly the input, then resets. */
  prefund: boolean;
  data: Hex;
}

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/**
 * The market's own Uniswap v4 pool through UniversalRouter, paying `recipient` (the account). The route settles exactly
 * `amountIn`, the plan's `routeIn`, so nothing else parked in the router joins it, and sweeps any of the input the
 * router still holds back to the account, which refunds it to its owner (encodeRouterSwap): a buy, and a partial sale.
 * Only a whole close passes maxUint256 and settles the router's balance: the account decides how much it sells when
 * the close lands (after a trim, or less its fee in collateral when the oracle can't price it). Collateral parked in
 * the router is then sold with it and counts toward the per-unit floor, so the app sweeps it to the wallet first
 * (sweepRouterTx). The router's own minimum, per-hop floor and deadline still apply, on top of the account's check.
 */
export function uniswapLeg(
  d: SkateDeployment,
  m: SkateMarket,
  tokenIn: Address,
  recipient: Address,
  b: SwapBounds,
  amountIn: bigint,
): SwapLeg {
  assertSkatePool(m);
  if (b.minAmountOut <= 0n || b.minPriceX36 <= 0n) throw new Error("Swap has no price floor");
  if (b.deadline <= 0n) throw new Error("Swap has no deadline");
  const selling = tokenIn.toLowerCase() === m.collateral.address.toLowerCase();
  // A buy's amount is always known: the account checks what it gets against the oracle value of what it put in, which
  // a whole-balance settle could inflate with someone else's tokens.
  if (!selling && amountIn === maxUint256) throw new Error("A buy needs the exact amount it swaps");
  return {
    target: d.uniswap.universalRouter,
    spender: ZERO_ADDRESS,
    prefund: true,
    data: encodeRouterSwap(m.pool, tokenIn, recipient, b, amountIn),
  };
}

/**
 * Whether a `version` account pays the vault router by approval (the router pulls exactly what the account sold, and
 * maxUint256 is the whole approval): from v11, on a deployment whose router pulls (`vaultRouterPull`). Older accounts
 * prefund it, as they do any router.
 */
export const vaultRouterPulls = (d: Pick<SkateDeployment, "vaultRouterPull" | "accounts">, version?: AccountVersion | null): boolean =>
  !!d.vaultRouterPull && (version ?? d.accounts?.version ?? 0) >= 11;

/**
 * A vault market's own vault through SkateVaultRouter, paying `recipient` (the account): deposit `amountIn` of the loan
 * token for shares, or redeem `amountIn` shares for the loan token, at the vault's rate. `amountIn` must be exactly
 * what the account sends the route (the plan's `routeIn`): the router spends that and returns any more. It refuses
 * less than `minOut`; the account checks the oracle bounds on top, as for a pool. Vaults have no deadline of their
 * own: the account's applies. A v11 account (`version`, default the deployment's current one) approves the router,
 * which pulls exactly that, so a whole close (maxUint256) sells what the account sold and nothing parked in the
 * router (vaultRouterPulls); an older one prefunds it.
 */
export function vaultLeg(
  d: SkateDeployment,
  m: SkateMarket,
  tokenIn: Address,
  recipient: Address,
  amountIn: bigint,
  minOut: bigint,
  version?: AccountVersion | null,
): SwapLeg {
  if (!m.vault) throw new Error(`${m.symbol} isn't a vault market`);
  if (!d.vaultRouter) throw new Error("This deployment has no vault router");
  if (amountIn <= 0n) throw new Error("Swap has no amount");
  if (minOut <= 0n) throw new Error("Swap has no minimum");
  const selling = tokenIn.toLowerCase() === m.collateral.address.toLowerCase();
  if (!selling && tokenIn.toLowerCase() !== m.loan.address.toLowerCase()) throw new Error(`Token ${tokenIn} is not in ${m.symbol}`);
  const data = encodeFunctionData({
    abi: vaultRouterAbi,
    functionName: selling ? "redeem" : "deposit",
    args: [m.collateral.address, recipient, amountIn, minOut],
  });
  if (vaultRouterPulls(d, version)) return { target: d.vaultRouter, spender: d.vaultRouter, prefund: false, data };
  return { target: d.vaultRouter, spender: ZERO_ADDRESS, prefund: true, data };
}

/**
 * A mirror deployment's SkateMirrorRouter, aggregator style: the account approves exactly `amountIn` (the plan's
 * `routeIn`; maxUint256 sells all it approves, its whole balance), the router pulls it and pays `recipient` at
 * mainnet's aggregator price, held to the minimum, the per-unit floor and the deadline.
 */
export function mirrorRouterLeg(
  d: SkateDeployment,
  m: SkateMarket,
  tokenIn: Address,
  recipient: Address,
  amountIn: bigint,
  b: SwapBounds,
): SwapLeg {
  if (!d.mirrorRouter) throw new Error("This deployment has no mirror router");
  if (m.vault) throw new Error(`${m.symbol} is a vault market`);
  if (amountIn <= 0n) throw new Error("Swap has no amount");
  if (b.minAmountOut <= 0n || b.minPriceX36 <= 0n) throw new Error("Swap has no price floor");
  if (b.deadline <= 0n) throw new Error("Swap has no deadline");
  const selling = tokenIn.toLowerCase() === m.collateral.address.toLowerCase();
  if (!selling && tokenIn.toLowerCase() !== m.loan.address.toLowerCase()) throw new Error(`Token ${tokenIn} is not in ${m.symbol}`);
  const tokenOut = selling ? m.loan.address : m.collateral.address;
  const data = encodeFunctionData({
    abi: mirrorRouterAbi,
    functionName: "swap",
    args: [tokenIn, tokenOut, amountIn, b.minAmountOut, b.minPriceX36, recipient, b.deadline],
  });
  return { target: d.mirrorRouter, spender: d.mirrorRouter, prefund: false, data };
}

/**
 * The route for any market: its vault (vaultLeg), the mirror router on a mirror deployment (mirrorRouterLeg), or its
 * Uniswap pool (uniswapLeg). Each needs `amountIn`, the plan's `routeIn`: exactly what the account sends the route.
 * `version` is the account's (default: the deployment's current one), which decides how it pays the vault router.
 */
export function marketLeg(
  d: SkateDeployment,
  m: SkateMarket,
  tokenIn: Address,
  recipient: Address,
  b: SwapBounds,
  amountIn?: bigint,
  version?: AccountVersion | null,
): SwapLeg {
  if (amountIn === undefined) throw new Error(`${m.symbol} needs the amount the account sends its route`);
  if (!m.vault && !d.mirrorRouter) return uniswapLeg(d, m, tokenIn, recipient, b, amountIn);
  if (!m.vault) return mirrorRouterLeg(d, m, tokenIn, recipient, amountIn, b);
  return vaultLeg(d, m, tokenIn, recipient, amountIn, b.minAmountOut, version);
}

/** UniversalRouter's SWEEP command (Commands.sol). */
const ROUTER_SWEEP: Hex = "0x04";

/**
 * UniversalRouter's balance of `m`'s collateral: someone's tokens parked there, which a whole account close (the one
 * sale that settles the router's balance) would sell along with the position, where they can drag the sale's average
 * price under its per-unit floor and revert it. 0 for a market that doesn't sell through UniversalRouter (a vault
 * market, any market on a mirror deployment). Read it before a whole close and, if it's more than 0, send
 * sweepRouterTx first.
 */
export async function readRouterCollateral(
  client: PublicClient,
  d: Pick<SkateDeployment, "uniswap" | "mirrorRouter">,
  m: SkateMarket,
): Promise<bigint> {
  if (m.vault || d.mirrorRouter) return 0n;
  return client.readContract({ address: m.collateral.address, abi: tokenAbi, functionName: "balanceOf", args: [d.uniswap.universalRouter] });
}

/**
 * Sweep UniversalRouter's whole balance of `m`'s collateral to `to` (the user's wallet), sent from the wallet before a
 * whole close when readRouterCollateral finds any. Anyone may sweep the router, so whoever parked it there loses it to
 * the first sweeper; this makes that the user. `deadline` is the router's (default: none).
 */
export function sweepRouterTx(d: Pick<SkateDeployment, "uniswap">, m: SkateMarket, to: Address, deadline: bigint = maxUint256): TxRequest {
  const sweep = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [m.collateral.address, to, 0n]);
  return {
    to: d.uniswap.universalRouter,
    data: encodeFunctionData({ abi: universalRouterAbi, functionName: "execute", args: [ROUTER_SWEEP, [sweep], deadline] }),
  };
}

/** A placeholder for actions with nothing to swap (the account never calls it). */
const NO_SWAP: SwapLeg = { target: ZERO_ADDRESS, spender: ZERO_ADDRESS, prefund: false, data: "0x" };

/** A transaction to send from the owner's wallet. */
export interface TxRequest {
  to: Address;
  data: Hex;
}

export interface AccountContext {
  deployment: SkateDeployment;
  market: SkateMarket;
  account: AccountHolder;
}

/**
 * Call the account directly, or deploy it and call it in one transaction through the factory. Only the current
 * version's account deploys this way: createAndCall deploys the wallet's current account and runs the call there, so
 * a call meant for an older account that was never deployed (anyone can supply collateral to its address) would act
 * on the current account's position instead.
 */
export function viaAccount(d: SkateDeployment, account: AccountHolder, data: Hex): TxRequest {
  if (account.deployed) return { to: account.address, data };
  if (!d.accounts) throw new Error("This deployment has no skate9 accounts");
  if (account.previous || holderVersion(d, account) !== d.accounts.version) throw new Error("This account isn't deployed");
  return { to: d.accounts.factory, data: encodeFunctionData({ abi: accountFactoryAbi, functionName: "createAndCall", args: [data] }) };
}

/**
 * The account's oracle tolerance: the plan's on-chain loss limit, in whole bps, within what the account accepts
 * (MAX_BUY_TOLERANCE_BPS buying collateral, MAX_SELL_TOLERANCE_BPS selling it).
 */
export function accountTolerance(maxLossBps: number, side: "buy" | "sell"): number {
  const v = Math.ceil(maxLossBps);
  const cap = side === "buy" ? MAX_BUY_TOLERANCE_BPS : MAX_SELL_TOLERANCE_BPS;
  if (!Number.isFinite(v) || v < 0 || v > cap) throw new Error(`Invalid oracle tolerance: ${maxLossBps}`);
  return v;
}

/**
 * accountTolerance for `m`, at least 1 bp on a vault market: a vault fills at its own rate, which the oracle's rounding
 * can put a hair under the oracle value, so a 0 tolerance would never fill.
 */
export function routeTolerance(m: SkateMarket, maxLossBps: number, side: "buy" | "sell"): number {
  const t = accountTolerance(maxLossBps, side);
  return m.vault && t < 1 ? 1 : t;
}

/**
 * An open's arguments for a skate9 account: the planner's, plus the highest LTV (WAD) the buy may leave the position
 * at. A v9 account reverts a buy that lands above it, so an open sized on a wrong read of the position can't land
 * deeper than the owner chose. Older versions have no such check.
 */
export type AccountOpenArgs = OpenArgs & { maxLtv?: bigint };

/** SkateAccount ChunkParams, as encoded. */
export interface ChunkRest {
  depositLoan: bigint;
  borrowAssets: bigint;
  chunks: number;
  maxOracleDeviationBps: number;
  minInterval: number;
  deadline: number;
  maxLtv: bigint;
}

/**
 * open (or openChunked, with `rest`) calldata for a `version` account: v7 and v7.1 have no fee cap, v9 adds the LTV
 * ceiling, which a v9 buy must carry (under the market's LLTV).
 */
export function encodeOpen(
  version: AccountVersion,
  m: SkateMarket,
  a: AccountOpenArgs,
  maxOracleDeviationBps: number,
  swap: SwapLeg,
  rest?: ChunkRest,
): Hex {
  const base = {
    market: m.params,
    depositCollateral: a.equityCollateral,
    depositLoan: a.equityLoan,
    borrowAssets: a.borrowAssets,
    minCollateralOut: a.minCollateralOut,
    maxOracleDeviationBps,
    deadline: a.deadline,
    swap,
  };
  if (version >= 9) {
    // Ignored on chain when adding collateral alone.
    const buys = a.borrowAssets + a.equityLoan > 0n;
    const maxLtv = a.maxLtv ?? 0n;
    if (buys && (maxLtv <= 0n || maxLtv > m.params.lltv)) throw new Error("A v9 open needs its LTV ceiling (maxLtv), at most the LLTV");
    const p = { ...base, maxFeeBps: a.maxFeeBps ?? 0, maxLtv: buys ? maxLtv : 0n };
    return rest
      ? encodeFunctionData({ abi: accountAbi, functionName: "openChunked", args: [p, rest] })
      : encodeFunctionData({ abi: accountAbi, functionName: "open", args: [p] });
  }
  if (version >= 8) {
    const p = { ...base, maxFeeBps: a.maxFeeBps ?? 0 };
    return rest
      ? encodeFunctionData({ abi: accountAbiV8, functionName: "openChunked", args: [p, rest] })
      : encodeFunctionData({ abi: accountAbiV8, functionName: "open", args: [p] });
  }
  // v7 and v7.1 (which the deploy scripts record as 7).
  if (version >= 7) {
    return rest
      ? encodeFunctionData({ abi: accountAbiV71, functionName: "openChunked", args: [base, rest] })
      : encodeFunctionData({ abi: accountAbiV71, functionName: "open", args: [base] });
  }
  throw new Error(`Can't open on a version ${version} account`);
}

/**
 * The version an open on `account` is encoded for. Only the current version's account takes new money: a buy on an
 * older one is refused (move the position first). Collateral alone may still go in, which only lowers its risk.
 */
export function openVersion(d: SkateDeployment, account: AccountHolder, buys: boolean): AccountVersion {
  const version = holderVersion(d, account)!;
  const current = !account.previous && version === d.accounts?.version;
  if (buys && !current) throw new Error("Open on the current account. Move this position first.");
  return version;
}

/**
 * Open or increase through the account. `a` and `maxLossBps` come from planIncrease (its args and preview); `leg`
 * defaults to the market's own route (marketLeg: its Uniswap pool, or its vault). Encoded for the account's version;
 * a v9 buy carries `a.maxLtv`.
 */
export function accountOpenTx(ctx: AccountContext, a: AccountOpenArgs, maxLossBps: number, leg?: SwapLeg): TxRequest {
  const { deployment: d, market: m, account } = ctx;
  const amountIn = a.borrowAssets + a.equityLoan;
  const version = openVersion(d, account, amountIn > 0n);
  const swap =
    amountIn === 0n
      ? NO_SWAP
      : (leg ??
        marketLeg(d, m, m.loan.address, account.address, {
          minAmountOut: a.minCollateralOut,
          minPriceX36: a.minPriceX36,
          deadline: a.deadline,
        }, a.routeIn, version));
  return viaAccount(d, account, encodeOpen(version, m, a, routeTolerance(m, maxLossBps, "buy"), swap));
}

/**
 * Reduce or close through the account. A close (everything sold, or the rest withdrawn) burns every share the account
 * holds when it lands, so interest accrued in between can't leave dust behind.
 */
export function accountReduceTx(ctx: AccountContext, a: DeleverageArgs, maxLossBps: number, leg?: SwapLeg): TxRequest {
  const { deployment: d, market: m, account } = ctx;
  const closes = a.withdrawRest || a.collateralToSell === maxUint256;
  // Selling everything: the account sells whatever balance it holds when the close lands, which a trim in between
  // can shrink (DOS-4, A:F-08). The absolute minimum, sized on the balance at planning, would then refuse the close,
  // so it drops to 1 (routers refuse 0) and the bound goes per unit instead: on a pool, the planned minimum over the
  // planned amount, as the router's per-hop price floor (never under the plan's oracle floor); on a vault, which sells
  // at the rate its oracle reads, the account's own floor at the oracle price on what it actually sells. The routes
  // take whatever the account sends (maxUint256): UniversalRouter settles its own whole balance, so collateral parked
  // there is sold too and counts toward the per-unit floor, which it can drag under (2026-10-29 final F-02: the app
  // sweeps the router to the wallet first, sweepRouterTx). The vault router pulls exactly what a v11 account sold, and
  // redeems all it holds for an older one. The account still needs the proceeds to cover the debt. A partial sale's
  // amount is known: its route settles exactly that and sweeps the rest back to the account.
  const whole = a.collateralToSell === maxUint256;
  const routeIn = whole ? maxUint256 : (a.routeIn ?? a.collateralToSell);
  const minLoanOut = whole ? 1n : a.minLoanOut;
  let minPriceX36 = a.minPriceX36;
  if (whole && !m.vault) {
    if (!a.routeIn || a.routeIn === maxUint256) throw new Error("A whole-position sale needs the amount it was planned on");
    const perUnit = (a.minLoanOut * ORACLE_PRICE_SCALE) / a.routeIn;
    if (perUnit > minPriceX36) minPriceX36 = perUnit;
  }
  const swap =
    leg ??
    marketLeg(d, m, m.collateral.address, account.address, {
      minAmountOut: minLoanOut,
      minPriceX36,
      deadline: a.deadline,
    }, routeIn, holderVersion(d, account));
  const data = encodeFunctionData({
    abi: accountAbi,
    functionName: "reduce",
    args: [
      {
        market: m.params,
        repayShares: closes ? maxUint256 : a.repayShares,
        collateralToSell: a.collateralToSell,
        minLoanOut,
        maxOracleDeviationBps: routeTolerance(m, maxLossBps, "sell"),

        withdrawRest: a.withdrawRest,
        deadline: a.deadline,
        swap,
      },
    ],
  });
  return viaAccount(d, account, data);
}

/** Repay from the wallet and/or withdraw collateral through the account. No swap. */
export function accountRepayTx(ctx: AccountContext, a: RepayArgs): TxRequest {
  const data = encodeFunctionData({
    abi: accountAbi,
    functionName: "repay",
    args: [{ market: ctx.market.params, pull: a.pull, repayShares: a.repayShares, withdrawCollateral: a.withdrawCollateral }],
  });
  return viaAccount(ctx.deployment, ctx.account, data);
}

/**
 * Take collateral out with no repay and no sale (a withdraw-only repay; planWithdraw sizes it): `amount`, or
 * maxUint256 for all of it once there's no debt. It pays skate9's fee in the asset, and pulls no USDG, so it works
 * from an account whose USDG is frozen.
 */
export const accountWithdrawTx = (ctx: AccountContext, amount: bigint): TxRequest =>
  accountRepayTx(ctx, { pull: 0n, repayShares: 0n, withdrawCollateral: amount });

/**
 * The exit for an account the loan token's issuer froze (it can't pull or receive USDG, so repay and reduce revert),
 * sent from the owner's wallet in order: approve Morpho for the debt and its accrual buffer, repay the account's
 * whole debt on Morpho directly (anyone may repay for anyone), then take every unit of collateral back with a
 * withdraw-only repay. Repaying the planned shares means a repay of even one share by someone else first makes the
 * Morpho step revert: read the position again and rebuild.
 */
export function frozenAccountExitTxs(
  ctx: AccountContext,
  snap: Pick<AnyMarketSnapshot, "market" | "oraclePrice" | "accountVersion">,
  position: UserPosition,
): TxRequest[] {
  const { deployment: d, market: m, account } = ctx;
  const txs: TxRequest[] = [];
  if (position.borrowShares > 0n) {
    const pull = planRepayClose({ snap: snap as AnyMarketSnapshot, position }).args.pull;
    txs.push({ to: m.loan.address, data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [d.morpho, pull] }) });
    txs.push({
      to: d.morpho,
      data: encodeFunctionData({ abi: morphoAbi, functionName: "repay", args: [m.params, 0n, position.borrowShares, account.address, "0x"] }),
    });
  }
  txs.push(accountWithdrawTx(ctx, maxUint256));
  return txs;
}

/** Add collateral without borrowing (lowers leverage): an open with nothing to swap, so no deadline to keep. */
export function accountSupplyCollateralTx(ctx: AccountContext, amount: bigint): TxRequest {
  return accountOpenTx(
    ctx,
    { equityCollateral: amount, equityLoan: 0n, borrowAssets: 0n, minCollateralOut: 0n, minPriceX36: 0n, deadline: maxUint256 },
    0,
  );
}

/* MOVING IN */

const NO_AUTH: SignedAuthorization = {
  authorization: { authorizer: ZERO_ADDRESS, authorized: ZERO_ADDRESS, isAuthorized: false, nonce: 0n, deadline: 0n },
  signature: { v: 0, r: `0x${"00".repeat(32)}`, s: `0x${"00".repeat(32)}` },
};

/**
 * Move `source`'s position in `market` into the account in one transaction, with no swap (SkateAccount.migrate).
 * `source` is the owner's wallet, or the owner's account on an older skate9 version. From a wallet, `allow` and
 * `revoke` are Morpho authorizations the wallet signs (nonce n and n+1): the account gets permission, moves the
 * position and gives the permission back, all in the same transaction. v8 refuses a wallet move that would leave the
 * account authorized, so a wallet move needs `revoke`. From a wallet the move pays skate9's fee on the collateral, in
 * collateral (`tradeFee(collateral, snap.tradeFeeBps)`), at most `maxFeeBps` (pass the snapshot's `tradeFeeBps`);
 * from an older skate9 account it's free.
 */
export function accountMigrateTx(
  ctx: AccountContext,
  source: Address,
  allow?: SignedAuthorization,
  revoke?: SignedAuthorization,
  maxFeeBps = 0,
): TxRequest {
  const args = [ctx.market.params, source, allow ?? NO_AUTH, revoke ?? NO_AUTH] as const;
  const data =
    holderVersion(ctx.deployment, ctx.account)! >= 8
      ? encodeFunctionData({ abi: accountAbi, functionName: "migrate", args: [...args, maxFeeBps] })
      : encodeFunctionData({ abi: accountAbiV71, functionName: "migrate", args });

  return viaAccount(ctx.deployment, ctx.account, data);
}

/* MOVING BETWEEN MARKETS (v12) */

/** SkateAccountMoves MigrateParams, as encoded (field order is the Solidity struct's). */
export interface MigrateMarketParams {
  from: MarketParams;
  to: MarketParams;
  source: Address;
  allow: SignedAuthorization;
  revoke: SignedAuthorization;
  maxFeeBps: number;
  pullLoan: bigint;
  pullCollateral: bigint;
  sell: bigint;
  minLoanOut: bigint;
  maxOracleDeviationBps: number;
  maxLtv: bigint;
  deadline: bigint;
  swap: SwapLeg;
}

/** migrateMarket calldata (a v12 account). */
export const encodeMigrateMarket = (p: MigrateMarketParams): Hex =>
  encodeFunctionData({ abi: accountAbi, functionName: "migrateMarket", args: [p] });

/** Where a move between markets goes: the owner's current account, the market the position leaves and the one it enters. */
export interface MoveMarketContext {
  deployment: SkateDeployment;
  account: AccountHolder;
  from: SkateMarket;
  to: SkateMarket;
}

/** What accountMigrateMarketTx sends: planMoveMarket's `args`, as they are. */
export interface MoveMarketArgs {
  pullLoan: bigint;
  pullCollateral: bigint;
  sell: bigint;
  minLoanOut: bigint;
  minPriceX36: bigint;
  routeIn: bigint;
  maxOracleDeviationBps: number;
  maxLtv: bigint;
  maxFeeBps: number;
  deadline: bigint;
}

/**
 * Move a whole position from `ctx.from` to `ctx.to` (same collateral and loan token) in the owner's v12 account, in one
 * transaction (SkateAccount.migrateMarket): `a` is planMoveMarket's `args`. `source` holds the position: the account
 * itself (no signatures), the owner's wallet (with `allow` and `revoke`, Morpho authorizations of the account the wallet
 * signs at nonce n and n+1, as accountMigrateTx takes them: a key-held wallet's move needs the revoke), or the owner's
 * account on the previous version once it authorized this one (authorizeSuccessorTx; no signatures). The account
 * pulls `pullLoan` and `pullCollateral` from the owner, so approve it for them first (the plan's `approvals`). A sale
 * goes through `leg`, by default the market's own route (marketLeg) for exactly `a.routeIn`. A first move from the
 * wallet deploys the account in the same transaction (createAndCall); the signatures name its predicted address.
 */
export function accountMigrateMarketTx(
  ctx: MoveMarketContext,
  a: MoveMarketArgs,
  o: { source: Address; allow?: SignedAuthorization; revoke?: SignedAuthorization; leg?: SwapLeg },
): TxRequest {
  const { deployment: d, account, from, to } = ctx;
  const version = holderVersion(d, account)!;
  if (account.previous || version !== d.accounts?.version) throw new Error("Move on the current account. Move this position to it first.");
  if (version < 12) throw new Error("This account can't move a position between markets");
  const self = o.source.toLowerCase() === account.address.toLowerCase();
  if (self && (o.allow || o.revoke)) throw new Error("A move of the account's own position takes no signatures");
  if (self && !account.deployed) throw new Error("This account isn't deployed");
  if (self && from.id.toLowerCase() === to.id.toLowerCase()) throw new Error("The position is already on this market");
  const sells = a.sell > 0n;
  const swap = !sells
    ? NO_SWAP
    : (o.leg ??
      marketLeg(d, to, to.collateral.address, account.address, { minAmountOut: a.minLoanOut, minPriceX36: a.minPriceX36, deadline: a.deadline }, a.routeIn, version));
  const data = encodeMigrateMarket({
    from: from.params,
    to: to.params,
    source: o.source,
    allow: o.allow ?? NO_AUTH,
    revoke: o.revoke ?? NO_AUTH,
    maxFeeBps: a.maxFeeBps,
    pullLoan: a.pullLoan,
    pullCollateral: a.pullCollateral,
    sell: a.sell,
    minLoanOut: sells ? a.minLoanOut : 0n,
    maxOracleDeviationBps: sells ? routeTolerance(to, a.maxOracleDeviationBps, "sell") : 0,
    maxLtv: a.maxLtv,
    deadline: a.deadline,
    swap,
  });
  return viaAccount(d, account, data);
}

/* MOVING ON (from the previous skate9 version) */

/**
 * Step 1 of moving positions from the wallet's account on the previous version (`previous`) into the current one
 * (`next`): the old account lets the new one take its positions over, once the factory has named the new version for
 * its successor delay. It ends its chunk orders first. Moving is free. Sent from the wallet.
 */
export function authorizeSuccessorTx(previous: Address, next: Address): TxRequest {
  return { to: previous, data: encodeFunctionData({ abi: accountAbi, functionName: "authorizeSuccessor", args: [next] }) };
}

/** Step 2, once per market: the new account moves the old account's position in (see accountMigrateTx). */
export const moveFromPreviousTx = (ctx: AccountContext, previous: Address): TxRequest => accountMigrateTx(ctx, previous);

/**
 * Take back the successor's Morpho permission on `account`: the owner sends it once every position has moved (no
 * account version takes its own grant back), or anyone once the factory stops naming that successor.
 */
export function revokeSuccessorTx(account: Address): TxRequest {
  return { to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "revokeSuccessor" }) };
}
