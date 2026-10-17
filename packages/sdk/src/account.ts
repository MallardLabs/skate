import { concat, encodeFunctionData, getContractAddress, keccak256, maxUint256, pad, type Address, type Hex, type PublicClient } from "viem";
import { accountAbi, accountFactoryAbi, previousAccountAbi } from "./abis";
import type { DeleverageArgs, OpenArgs, RepayArgs, SignedAuthorization } from "./bundles";
import type { SkateDeployment, SkateMarket } from "./deployments";
import { BPS, ORACLE_PRICE_SCALE } from "./math";
import type { MarketSnapshot } from "./reads";
import { assertSkatePool, encodeRouterSwap, MAX_BUY_TOLERANCE_BPS, MAX_SELL_TOLERANCE_BPS, type SwapBounds } from "./swap";

/**
 * skate9 accounts (contracts/src/SkateAccount.sol). Each wallet gets one small contract, deployed by the factory at a
 * CREATE2 address, that is the Morpho borrower for every position opened through it. It calls Morpho directly, takes
 * skate9's share of the interest (10% on longs, 1% on Earn), and runs each swap through an allowlisted router with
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
}

/** ERC-1167 minimal proxy creation code around `implementation` (OpenZeppelin Clones). */
const cloneInitCode = (implementation: Address): Hex =>
  concat(["0x3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, "0x5af43d82803e903d91602b57fd5bf3"]);

/** The account address for `owner`, deployed or not (the factory's accountOf, computed offline). */
export function predictAccount(accounts: NonNullable<SkateDeployment["accounts"]>, owner: Address): Address {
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
  return { kind: "account", address, deployed: !!code && code !== "0x" };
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
 * The market's own Uniswap v4 pool through UniversalRouter, paying `recipient` (the account). The router's own
 * minimum, per-hop oracle floor and deadline still apply, on top of the account's check.
 */
export function uniswapLeg(d: SkateDeployment, m: SkateMarket, tokenIn: Address, recipient: Address, b: SwapBounds): SwapLeg {
  assertSkatePool(m);
  if (b.minAmountOut <= 0n || b.minPriceX36 <= 0n) throw new Error("Swap has no price floor");
  if (b.deadline <= 0n) throw new Error("Swap has no deadline");
  return { target: d.uniswap.universalRouter, spender: ZERO_ADDRESS, prefund: true, data: encodeRouterSwap(m.pool, tokenIn, recipient, b) };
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

/** Call the account directly, or deploy it and call it in one transaction through the factory. */
function viaAccount(d: SkateDeployment, account: AccountHolder, data: Hex): TxRequest {
  if (account.deployed) return { to: account.address, data };
  if (!d.accounts) throw new Error("This deployment has no skate9 accounts");
  return { to: d.accounts.factory, data: encodeFunctionData({ abi: accountFactoryAbi, functionName: "createAndCall", args: [data] }) };
}

/**
 * The account's oracle tolerance: the plan's on-chain loss limit, in whole bps, within what the account accepts
 * (MAX_BUY_TOLERANCE_BPS buying collateral, MAX_SELL_TOLERANCE_BPS selling it).
 */
function deviation(maxLossBps: number, side: "buy" | "sell"): number {
  const v = Math.ceil(maxLossBps);
  const cap = side === "buy" ? MAX_BUY_TOLERANCE_BPS : MAX_SELL_TOLERANCE_BPS;
  if (!Number.isFinite(v) || v < 0 || v > cap) throw new Error(`Invalid oracle tolerance: ${maxLossBps}`);
  return v;
}

/**
 * Open or increase through the account. `a` and `maxLossBps` come from planIncrease (its args and preview); `leg`
 * defaults to the market's Uniswap pool.
 */
export function accountOpenTx(ctx: AccountContext, a: OpenArgs, maxLossBps: number, leg?: SwapLeg): TxRequest {
  const { deployment: d, market: m, account } = ctx;
  const amountIn = a.borrowAssets + a.equityLoan;
  const swap =
    amountIn === 0n
      ? NO_SWAP
      : (leg ??
        uniswapLeg(d, m, m.loan.address, account.address, {
          minAmountOut: a.minCollateralOut,
          minPriceX36: a.minPriceX36,
          deadline: a.deadline,
        }));
  const data = encodeFunctionData({
    abi: accountAbi,
    functionName: "open",
    args: [
      {
        market: m.params,
        depositCollateral: a.equityCollateral,
        depositLoan: a.equityLoan,
        borrowAssets: a.borrowAssets,
        minCollateralOut: a.minCollateralOut,
        maxOracleDeviationBps: deviation(maxLossBps, "buy"),
        deadline: a.deadline,
        swap,
      },
    ],
  });
  return viaAccount(d, account, data);
}

/**
 * Reduce or close through the account. A close (everything sold, or the rest withdrawn) burns every share the account
 * holds when it lands, so a fee the keeper borrowed in between can't leave dust behind.
 */
export function accountReduceTx(ctx: AccountContext, a: DeleverageArgs, maxLossBps: number, leg?: SwapLeg): TxRequest {
  const { deployment: d, market: m, account } = ctx;
  const closes = a.withdrawRest || a.collateralToSell === maxUint256;
  const swap =
    leg ??
    uniswapLeg(d, m, m.collateral.address, account.address, {
      minAmountOut: a.minLoanOut,
      minPriceX36: a.minPriceX36,
      deadline: a.deadline,
    });
  const data = encodeFunctionData({
    abi: accountAbi,
    functionName: "reduce",
    args: [
      {
        market: m.params,
        repayShares: closes ? maxUint256 : a.repayShares,
        collateralToSell: a.collateralToSell,
        minLoanOut: a.minLoanOut,
        maxOracleDeviationBps: deviation(maxLossBps, "sell"),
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
 * position and gives the permission back, all in the same transaction.
 */
export function accountMigrateTx(ctx: AccountContext, source: Address, allow?: SignedAuthorization, revoke?: SignedAuthorization): TxRequest {
  const data = encodeFunctionData({
    abi: accountAbi,
    functionName: "migrate",
    args: [ctx.market.params, source, allow ?? NO_AUTH, revoke ?? NO_AUTH],
  });
  return viaAccount(ctx.deployment, ctx.account, data);
}

/* MOVING ON (from the previous skate9 version) */

/**
 * Step 1 of moving positions from the wallet's account on the previous version (`previous`) into the current one
 * (`next`): the old account lets the new one take its positions over. It settles skate9's fee on `markets` (every
 * market the old account holds a position in) and ends their chunk orders first. Sent from the wallet.
 */
export function authorizeSuccessorTx(previous: Address, next: Address, markets: SkateMarket[]): TxRequest {
  return {
    to: previous,
    data: encodeFunctionData({ abi: previousAccountAbi, functionName: "authorizeSuccessor", args: [next, markets.map((m) => m.params)] }),
  };
}

/** Step 2, once per market: the new account moves the old account's position in (see accountMigrateTx). */
export const moveFromPreviousTx = (ctx: AccountContext, previous: Address): TxRequest => accountMigrateTx(ctx, previous);

/** Take back a successor's permission on a current-version account (the owner, or the successor once it's done). */
export function revokeSuccessorTx(account: Address): TxRequest {
  return { to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "revokeSuccessor" }) };
}

/* FEE */

/**
 * Bring skate9's fee on `market` up to date for `account` and record its position as it stands. Anyone may send it:
 * skate9's keeper does as soon as it sees debt repaid outside the account, so the fee stops counting that debt.
 */
export function checkpointTx(account: Address, market: SkateMarket): TxRequest {
  return { to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "checkpoint", args: [market.params] }) };
}

/** Morpho's borrow share price (assets per share, 1e36), as SkateAccountFactory.borrowSharePrice computes it. */
export const borrowSharePrice = (s: Pick<MarketSnapshot["state"], "totalBorrowAssets" | "totalBorrowShares">): bigint =>
  ((s.totalBorrowAssets + 1n) * ORACLE_PRICE_SCALE) / (s.totalBorrowShares + 10n ** 6n);

/**
 * An account's recorded fee state for a market. `feeRate` is the rate in force since the checkpoint; null on an older
 * account version, which charged the factory's current rate.
 */
export interface AccountFeeState {
  pendingFee: bigint;
  feeCheckpoint: bigint;
  feeRate?: number | null;
}

/**
 * skate9's fee owed by a position at the snapshot time: what the account has recorded but not collected, plus its
 * share of the interest since the last checkpoint, at the rate the account stored then. The account settles exactly
 * this at its next action.
 */
export function feeOwed(
  snap: Pick<MarketSnapshot, "state" | "skateFeeBps">,
  borrowShares: bigint,
  account: AccountFeeState,
): bigint {
  const price = borrowSharePrice(snap.state);
  const { pendingFee, feeCheckpoint } = account;
  if (feeCheckpoint === 0n || price <= feeCheckpoint) return pendingFee;
  const interest = (borrowShares * (price - feeCheckpoint)) / ORACLE_PRICE_SCALE;
  return pendingFee + (interest * BigInt(account.feeRate ?? snap.skateFeeBps)) / BPS;
}

/** An account's recorded fee state for a market (zeros when it isn't deployed yet). */
export async function readAccountFeeState(
  client: PublicClient,
  account: AccountHolder,
  market: SkateMarket,
): Promise<AccountFeeState> {
  if (!account.deployed) return { pendingFee: 0n, feeCheckpoint: 0n, feeRate: null };
  const [pendingFee, feeCheckpoint, feeRate] = await Promise.all([
    client.readContract({ address: account.address, abi: accountAbi, functionName: "pendingFee", args: [market.id] }),
    client.readContract({ address: account.address, abi: accountAbi, functionName: "feeCheckpoint", args: [market.id] }),
    client
      .readContract({ address: account.address, abi: accountAbi, functionName: "feeRate", args: [market.id] })
      .then(Number)
      .catch(() => null),
  ]);
  return { pendingFee, feeCheckpoint, feeRate };
}

/** The borrow rate with skate9's share on top: what a position actually pays, for costs and "% cheaper". */
export const effectiveBorrowRate = (rate: number, skateFeeBps: number) => rate * (1 + skateFeeBps / 10_000);
