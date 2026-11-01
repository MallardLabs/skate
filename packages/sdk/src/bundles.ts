import { encodeAbiParameters, encodeFunctionData, keccak256, maxUint256, type Address, type Hex } from "viem";
import { bundler3Abi, generalAdapter1Abi, morphoAbi } from "./abis";
import type { TxRequest } from "./account";
import type { MarketParams, SkateDeployment, SkateMarket } from "./deployments";
import { assertSkatePool, encodeRouterSwap } from "./swap";

/**
 * Legacy: positions held by the wallet itself, from before skate9 accounts, traded through Bundler3 and Morpho's
 * GeneralAdapter1. Nothing on chain checks the price here: a bundle's only bounds are the minimum out and oracle floor
 * the client computed from the oracle price and quote its RPC returned, and Morpho's own LLTV check. A skate9 account
 * checks both against the oracle on chain, so steer wallet positions into the account (accountMigrateTx) rather than
 * adding to them; these bundles stay for closing, reducing and repaying what's left.
 */

/** Bundler3's Call struct. */
export interface Call {
  to: Address;
  data: Hex;
  value: bigint;
  skipRevert: boolean;
  callbackHash: Hex;
}

const ZERO_HASH = `0x${"00".repeat(32)}` as Hex;

const callTupleType = [
  {
    type: "tuple[]",
    components: [
      { name: "to", type: "address" },
      { name: "data", type: "bytes" },
      { name: "value", type: "uint256" },
      { name: "skipRevert", type: "bool" },
      { name: "callbackHash", type: "bytes32" },
    ],
  },
] as const;

/** abi.encode(Call[]): the bytes GeneralAdapter1 forwards to Bundler3.reenter during a Morpho callback. */
export const encodeCalls = (calls: Call[]): Hex => encodeAbiParameters(callTupleType, [calls]);

const call = (to: Address, data: Hex, skipRevert = false): Call => ({
  to,
  data,
  value: 0n,
  skipRevert,
  callbackHash: ZERO_HASH,
});

/** A call whose target will reenter Bundler3 with `inner`; Bundler3 checks the hash before running it. */
const callWithCallback = (to: Address, data: Hex, inner: Call[]): Call => ({
  to,
  data,
  value: 0n,
  skipRevert: false,
  callbackHash: keccak256(encodeCalls(inner)),
});

export interface BundleContext {
  deployment: SkateDeployment;
  market: SkateMarket;
  user: Address;
}

const ga1 = (functionName: string, args: readonly unknown[]): Hex =>
  // viem's overload inference struggles with a runtime function name; the ABI still validates args at encode time.
  encodeFunctionData({ abi: generalAdapter1Abi, functionName, args } as never);

const mp = (m: MarketParams) => m;

/**
 * The swap inside a bundle: always the market's own pool, always with a minimum, an oracle floor and a deadline. It
 * settles `amountIn`, exactly what the bundle sent the router, and sweeps any of the input left there to `user`'s
 * wallet, not to the adapter, whose balance the next bundle anyone runs could take: a buy's USDG, a sale's collateral.
 * Nothing parked in the router joins the swap, where it could push a buy past its bounds or drag a sale under its
 * per-hop floor (2026-10-29 S-01, final F-02).
 */
function swapCall(
  d: SkateDeployment,
  m: SkateMarket,
  user: Address,
  tokenIn: Address,
  minOut: bigint,
  minPriceX36: bigint,
  deadline: bigint,
  amountIn: bigint,
): Call {
  assertSkatePool(m);
  if (minOut <= 0n || minPriceX36 <= 0n) throw new Error("Swap has no price floor");
  if (deadline <= 0n) throw new Error("Swap has no deadline");
  return call(
    d.uniswap.universalRouter,
    encodeRouterSwap(m.pool, tokenIn, d.generalAdapter1, { minAmountOut: minOut, minPriceX36, deadline }, amountIn, user),
  );
}

/** Optional first call: Morpho.setAuthorizationWithSig, so first-time users skip a separate authorize transaction. */
export interface SignedAuthorization {
  authorization: { authorizer: Address; authorized: Address; isAuthorized: boolean; nonce: bigint; deadline: bigint };
  signature: { v: number; r: Hex; s: Hex };
}

/**
 * Skippable: anyone can submit the signature to Morpho first and use up its nonce, and the adapter is then authorized
 * anyway. A bad signature still fails the bundle, on Morpho's "unauthorized" at the adapter's first call.
 */
function authorizationCall(d: SkateDeployment, auth: SignedAuthorization): Call {
  return call(
    d.morpho,
    encodeFunctionData({ abi: morphoAbi, functionName: "setAuthorizationWithSig", args: [auth.authorization, auth.signature] }),
    true,
  );
}

export interface OpenArgs {
  /** Collateral units pulled from the wallet (0 to add leverage to an existing position). */
  equityCollateral: bigint;
  /** USDG pulled from the wallet and swapped into collateral alongside the borrow (0 if none). */
  equityLoan: bigint;
  /** USDG borrowed and swapped into collateral. */
  borrowAssets: bigint;
  /**
   * Minimum collateral the swap must produce: the oracle-sized target, or the oracle limit on the USDG sold if higher.
   * Supplied on top of `equityCollateral`.
   */
  minCollateralOut: bigint;
  /** Oracle price floor for the swap: minimum collateral per USDG, raw units scaled 1e36. */
  minPriceX36: bigint;
  /** Unix seconds after which the swap reverts. */
  deadline: bigint;
  /**
   * What a skate9 account sends the route: the USDG put in less skate9's fee. Routes that take an exact amount (the
   * vault router) need it; the planners set it.
   */
  routeIn?: bigint;
  /**
   * The highest skate9 fee, in bps, a skate9 account's open accepts (v8 reverts above it): the fee the plan was sized
   * with, so a fee raised in between can't make the open pay more than its preview. The planners set it; 0 (the
   * default) suits an open that buys nothing.
   */
  maxFeeBps?: number;
  authorization?: SignedAuthorization;
}

/**
 * Open or increase a leveraged long in one transaction:
 *   pull equity -> supplyCollateral(equity + minOut) { borrow USDG -> swap to collateral } -> re-supply surplus -> sweep.
 * Morpho credits the collateral before the callback, so the borrow inside it is already backed. The swap pays the
 * UniversalRouter and sells exactly the borrow and the USDG equity in the market's v4 pool (see swap.ts); a fill below
 * the minimum, below the oracle floor, or after the deadline reverts the whole bundle. Legacy wallet positions only (see
 * the top of this file): new positions open in the wallet's skate9 account.
 */
export function buildOpenBundle(ctx: BundleContext, a: OpenArgs): Call[] {
  const { deployment: d, market: m, user } = ctx;
  const adapter = d.generalAdapter1;
  const collateralToken = m.collateral.address;
  const loanToken = m.loan.address;

  const router = d.uniswap.universalRouter;

  const inner: Call[] = [
    // Morpho rejects zero borrows, so a USDG-equity-only 1x open skips it.
    ...(a.borrowAssets > 0n ? [call(adapter, ga1("morphoBorrow", [mp(m.params), a.borrowAssets, 0n, 0n, router]))] : []),
    swapCall(d, m, user, loanToken, a.minCollateralOut, a.minPriceX36, a.deadline, a.borrowAssets + a.equityLoan),
  ];

  const bundle: Call[] = [];
  if (a.authorization) bundle.push(authorizationCall(d, a.authorization));
  if (a.equityCollateral > 0n) {
    bundle.push(call(adapter, ga1("erc20TransferFrom", [collateralToken, adapter, a.equityCollateral])));
  }
  if (a.equityLoan > 0n) {
    // USDG equity goes straight to the router; the inner swap sells it together with the borrow.
    bundle.push(call(adapter, ga1("erc20TransferFrom", [loanToken, router, a.equityLoan])));
  }
  bundle.push(
    callWithCallback(
      adapter,
      ga1("morphoSupplyCollateral", [mp(m.params), a.equityCollateral + a.minCollateralOut, user, encodeCalls(inner)]),
      inner,
    ),
  );
  // Swap output above the minimum: add it to the position. Reverts (skipped) when there is no surplus.
  bundle.push(call(adapter, ga1("morphoSupplyCollateral", [mp(m.params), maxUint256, user, "0x"]), true));
  // Anything left (normally nothing) goes back to the wallet.
  bundle.push(call(adapter, ga1("erc20Transfer", [collateralToken, user, maxUint256])));
  return bundle;
}

export interface DeleverageArgs {
  /**
   * Borrow shares to burn. Pass the position's full share balance to clear the debt; a full close (all collateral sold,
   * or `withdrawRest`) burns whatever balance the bundle finds instead.
   */
  repayShares: bigint;
  /** Collateral withdrawn and sold for USDG. maxUint256 sells all of it. */
  collateralToSell: bigint;
  /** Minimum USDG the swap must return. Must cover the assets owed for `repayShares`. */
  minLoanOut: bigint;
  /** Oracle price floor for the swap: minimum USDG per collateral, raw units scaled 1e36. */
  minPriceX36: bigint;
  /** Unix seconds after which the swap reverts. */
  deadline: bigint;
  /** Withdraw all remaining collateral to the wallet afterwards (full close, keeping the asset). */
  withdrawRest: boolean;
  /**
   * What the sale sends the route: `collateralToSell`, or the whole position (as planned) when that is maxUint256.
   * Routes settle exactly this (a whole account close aside, which settles what the account sends when it lands, held
   * per unit to `minLoanOut` over it); the planners set it.
   */
  routeIn?: bigint;
  authorization?: SignedAuthorization;
}

/**
 * Reduce or close a position in one transaction:
 *   repay(shares) { withdraw collateral -> swap to USDG } -> [withdraw rest] -> sweep USDG.
 * Morpho books the repayment before the callback, so the withdrawal inside it passes the health check. A full close
 * burns the live share balance (maxUint256): anyone may repay a share on the wallet's behalf, and burning the planned
 * balance would then underflow. The swap sells exactly what was planned (`routeIn`, or `collateralToSell`): a wallet's
 * collateral only changes in between if someone adds to it, which the sweep then hands back, or a liquidation takes
 * some, which reverts the bundle.
 */
export function buildDeleverageBundle(ctx: BundleContext, a: DeleverageArgs): Call[] {
  const { deployment: d, market: m, user } = ctx;
  const adapter = d.generalAdapter1;
  const router = d.uniswap.universalRouter;
  const closes = a.withdrawRest || a.collateralToSell === maxUint256;
  const selling = a.routeIn ?? a.collateralToSell;
  if (selling === maxUint256) throw new Error("A whole-position sale needs the amount it was planned on");

  const inner: Call[] = [
    call(adapter, ga1("morphoWithdrawCollateral", [mp(m.params), a.collateralToSell, router])),
    swapCall(d, m, user, m.collateral.address, a.minLoanOut, a.minPriceX36, a.deadline, selling),
  ];

  const bundle: Call[] = [];
  if (a.authorization) bundle.push(authorizationCall(d, a.authorization));
  bundle.push(
    callWithCallback(
      adapter,
      ga1("morphoRepay", [mp(m.params), 0n, closes ? maxUint256 : a.repayShares, maxUint256, user, encodeCalls(inner)]),
      inner,
    ),
  );
  if (a.withdrawRest) {
    bundle.push(call(adapter, ga1("morphoWithdrawCollateral", [mp(m.params), maxUint256, user])));
  }
  bundle.push(call(adapter, ga1("erc20Transfer", [m.loan.address, user, maxUint256])));
  return bundle;
}

export interface RepayArgs {
  /** USDG pulled from the wallet. It must cover what `repayShares` owes when the bundle lands; the rest comes back. */
  pull: bigint;
  /** Borrow shares to burn: maxUint256 burns the position's whole balance when the bundle runs, 0 skips the repay. */
  repayShares: bigint;
  /** Collateral withdrawn to the wallet afterwards: maxUint256 for all of it, 0 for none. */
  withdrawCollateral: bigint;
  authorization?: SignedAuthorization;
}

/**
 * Repay from the wallet, with no swap:
 *   pull USDG -> repay(shares) -> [withdraw collateral] -> sweep USDG.
 * Nothing goes through the pool, so its price doesn't matter. Withdrawing needs the adapter's Morpho authorization;
 * repaying alone doesn't.
 */
export function buildRepayBundle(ctx: BundleContext, a: RepayArgs): Call[] {
  const { deployment: d, market: m, user } = ctx;
  const adapter = d.generalAdapter1;
  const bundle: Call[] = [];
  if (a.authorization) bundle.push(authorizationCall(d, a.authorization));
  if (a.repayShares > 0n) {
    if (a.pull <= 0n) throw new Error("Repay pulls no USDG");
    bundle.push(call(adapter, ga1("erc20TransferFrom", [m.loan.address, adapter, a.pull])));
    bundle.push(call(adapter, ga1("morphoRepay", [mp(m.params), 0n, a.repayShares, maxUint256, user, "0x"])));
  }
  if (a.withdrawCollateral > 0n) {
    bundle.push(call(adapter, ga1("morphoWithdrawCollateral", [mp(m.params), a.withdrawCollateral, user])));
  }
  if (bundle.length === (a.authorization ? 1 : 0)) throw new Error("Nothing to repay or withdraw");
  // What the repay didn't need goes back to the wallet (a no-op when nothing's left).
  bundle.push(call(adapter, ga1("erc20Transfer", [m.loan.address, user, maxUint256])));
  return bundle;
}

/**
 * Revoke GeneralAdapter1's Morpho authorization, sent from the wallet itself. The adapter only ever acts for the wallet
 * that runs a bundle, so this is tidiness once the wallet holds no Morpho position of its own, not a fix.
 */
export const revokeAdapterTx = (d: Pick<SkateDeployment, "morpho" | "generalAdapter1">): TxRequest => ({
  to: d.morpho,
  data: encodeFunctionData({ abi: morphoAbi, functionName: "setAuthorization", args: [d.generalAdapter1, false] }),
});

/** Calldata for Bundler3.multicall(bundle). */
export const encodeMulticall = (bundle: Call[]): Hex =>
  encodeFunctionData({ abi: bundler3Abi, functionName: "multicall", args: [bundle] });

/** EIP-712 typed data for Morpho.setAuthorizationWithSig (Morpho's domain has no name/version). */
export function authorizationTypedData(args: {
  chainId: number;
  morpho: Address;
  authorizer: Address;
  authorized: Address;
  isAuthorized: boolean;
  nonce: bigint;
  deadline: bigint;
}) {
  return {
    domain: { chainId: args.chainId, verifyingContract: args.morpho },
    types: {
      Authorization: [
        { name: "authorizer", type: "address" },
        { name: "authorized", type: "address" },
        { name: "isAuthorized", type: "bool" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Authorization" as const,
    message: {
      authorizer: args.authorizer,
      authorized: args.authorized,
      isAuthorized: args.isAuthorized,
      nonce: args.nonce,
      deadline: args.deadline,
    },
  };
}

/**
 * Gas limit for a bundle: the node's estimate plus 30%. Bundles nest several calls deep (Bundler3 → adapter → Morpho
 * → callback → Bundler3 → UniversalRouter → PoolManager), and under the 63/64 forwarding rule a bare estimate can run out of gas in the
 * innermost call once the state moves by a block.
 */
export async function estimateBundleGas(
  client: { estimateGas: (args: { account: Address; to: Address; data: Hex }) => Promise<bigint> },
  account: Address,
  bundler3: Address,
  bundle: Call[],
): Promise<bigint> {
  const estimate = await client.estimateGas({ account, to: bundler3, data: encodeMulticall(bundle) });
  return (estimate * 13n) / 10n;
}
