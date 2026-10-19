import { concat, encodeAbiParameters, encodeFunctionData, getContractAddress, keccak256, maxUint256, pad, type Address, type Hex, type PublicClient } from "viem";
import { accountAbi, accountFactoryAbi } from "./abis";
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
export function accountTolerance(maxLossBps: number, side: "buy" | "sell"): number {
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
        maxOracleDeviationBps: accountTolerance(maxLossBps, "buy"),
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
        maxOracleDeviationBps: accountTolerance(maxLossBps, "sell"),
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
 * (`next`): the old account lets the new one take its positions over, once the factory has named the new version for
 * its successor delay. It settles skate9's fee on every market it has used and ends its chunk orders first; the new
 * account then carries any fee still owed. Sent from the wallet.
 */
export function authorizeSuccessorTx(previous: Address, next: Address): TxRequest {
  return { to: previous, data: encodeFunctionData({ abi: accountAbi, functionName: "authorizeSuccessor", args: [next] }) };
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
  /**
   * The position as the account's last action left it (null on an account version without the snapshot). Debt repaid
   * straight on Morpho since then, with the collateral untouched, still counts toward the fee until a checkpoint.
   */
  held?: { borrowShares: bigint; collateral: bigint } | null;
}

/**
 * skate9's fee owed by a position at the snapshot time: what the account has recorded but not collected, plus its
 * share of the interest since the last checkpoint, at the rate the account stored then, on the shares the account
 * charges (the held ones after an outside repay, as SkateAccount._accrueFee picks them). The account settles exactly
 * this at its next action. `position` is the live position, or just its borrow shares.
 */
export function feeOwed(
  snap: Pick<MarketSnapshot, "state" | "skateFeeBps">,
  position: bigint | { borrowShares: bigint; collateral: bigint },
  account: AccountFeeState,
): bigint {
  const price = borrowSharePrice(snap.state);
  const { pendingFee, feeCheckpoint } = account;
  if (feeCheckpoint === 0n || price <= feeCheckpoint) return pendingFee;
  const live = typeof position === "bigint" ? { borrowShares: position, collateral: null } : position;
  const h = account.held;
  const shares =
    h && live.collateral !== null && live.collateral >= h.collateral && h.borrowShares > live.borrowShares
      ? h.borrowShares
      : live.borrowShares;
  const interest = (shares * (price - feeCheckpoint)) / ORACLE_PRICE_SCALE;
  return pendingFee + (interest * BigInt(account.feeRate ?? snap.skateFeeBps)) / BPS;
}

/**
 * Account v5's implementation on Robinhood Chain testnet: it keeps the held snapshot in storage slot 4 but has no
 * getter (v6 added `held`), so the SDK reads the slot for its accounts.
 */
const V5_IMPLEMENTATIONS = new Set(["0x2fb9a09d9c783c45f03575f8ed1522a367273e4d"]);
const HELD_SLOT = 4n;

async function readHeld(client: PublicClient, account: Address, id: Hex): Promise<AccountFeeState["held"]> {
  try {
    const [borrowShares, collateral] = await client.readContract({ address: account, abi: accountAbi, functionName: "held", args: [id] });
    return { borrowShares, collateral };
  } catch {
    // An EIP-1167 clone's code carries its implementation at bytes 10..30.
    const code = await client.getCode({ address: account });
    if (!code || code.length < 62 || !V5_IMPLEMENTATIONS.has(`0x${code.slice(22, 62)}`.toLowerCase())) return null;
    const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, HELD_SLOT]));
    const raw = BigInt((await client.getStorageAt({ address: account, slot })) ?? "0x0");
    return { borrowShares: raw & ((1n << 128n) - 1n), collateral: raw >> 128n };
  }
}

/** An account's recorded fee state for a market (zeros when it isn't deployed yet). */
export async function readAccountFeeState(
  client: PublicClient,
  account: AccountHolder,
  market: SkateMarket,
): Promise<AccountFeeState> {
  if (!account.deployed) return { pendingFee: 0n, feeCheckpoint: 0n, feeRate: null, held: null };
  const [pendingFee, feeCheckpoint, feeRate, held] = await Promise.all([
    client.readContract({ address: account.address, abi: accountAbi, functionName: "pendingFee", args: [market.id] }),
    client.readContract({ address: account.address, abi: accountAbi, functionName: "feeCheckpoint", args: [market.id] }),
    client
      .readContract({ address: account.address, abi: accountAbi, functionName: "feeRate", args: [market.id] })
      .then(Number)
      .catch(() => null),
    readHeld(client, account.address, market.id).catch(() => null),
  ]);
  return { pendingFee, feeCheckpoint, feeRate, held };
}

/** The borrow rate with skate9's share on top: what a position actually pays, for costs and "% cheaper". */
export const effectiveBorrowRate = (rate: number, skateFeeBps: number) => rate * (1 + skateFeeBps / 10_000);
