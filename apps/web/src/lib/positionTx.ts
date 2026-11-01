import {
  accountOpenTx,
  accountReduceTx,
  accountRepayTx,
  accountSupplyCollateralTx,
  buildDeleverageBundle,
  buildOpenBundle,
  buildRepayBundle,
  encodeMulticall,
  holderVersion,
  planIncrease,
  readRouterCollateral,
  sweepRouterTx,
  tokenAbi,
  vaultRouterAbi,
  vaultRouterPulls,
  type Call,
  type DecreasePlan,
  type Holder,
  type IncreasePlan,
  type RepayArgs,
  type SignedAuthorization,
  type SkateDeployment,
  type SkateMarket,
  type TxRequest,
  type UnpricedClosePlan,
  type WalletState,
} from "@skate/sdk";
import { encodeFunctionData, type Address, type PublicClient } from "viem";
import { buildSupplyCollateralBundle } from "./bundles";
import type { TxJob } from "./tx";

/**
 * One place that turns a plan into a transaction for whoever holds the position: the skate9 account (calls it, or
 * deploys it and calls it through the factory) or, for positions from before accounts, the wallet itself (a Bundler3
 * bundle through GeneralAdapter1, with Morpho authorization).
 */

/** Bundler3.multicall(bundle). */
export const bundleTx = (d: SkateDeployment, bundle: Call[]): TxRequest => ({ to: d.bundler3, data: encodeMulticall(bundle) });

/** Who the user approves to pull deposit tokens. */
export const spenderFor = (d: SkateDeployment, h: Holder): Address => (h.kind === "account" ? h.address : d.generalAdapter1);

/** Morpho nonce to sign with, when a wallet-held position's adapter isn't authorized yet. Accounts never need one. */
export const authorizeNonceFor = (h: Holder, w: WalletState, needed = true): bigint | undefined =>
  h.kind === "wallet" && needed && !w.adapterAuthorized ? w.morphoNonce : undefined;

export function openTx(d: SkateDeployment, market: SkateMarket, h: Holder, plan: IncreasePlan, authorization?: SignedAuthorization): TxRequest {
  if (h.kind === "account") return accountOpenTx({ deployment: d, market, account: h }, plan.args, plan.preview.maxLossBps);
  return bundleTx(d, buildOpenBundle({ deployment: d, market, user: h.address }, { ...plan.args, authorization }));
}

export function reduceTx(d: SkateDeployment, market: SkateMarket, h: Holder, plan: DecreasePlan, authorization?: SignedAuthorization): TxRequest {
  if (h.kind === "account") return accountReduceTx({ deployment: d, market, account: h }, plan.args, plan.preview.maxLossBps);
  return bundleTx(d, buildDeleverageBundle({ deployment: d, market, user: h.address }, { ...plan.args, authorization }));
}

/**
 * Sell a whole position on a market with no price (planUnpricedClose): through the account, which takes skate9's fee
 * in collateral from v9 on, or the wallet's own bundle.
 */
export function unpricedCloseTx(d: SkateDeployment, market: SkateMarket, h: Holder, plan: UnpricedClosePlan, authorization?: SignedAuthorization): TxRequest {
  if (h.kind === "account") return accountReduceTx({ deployment: d, market, account: h }, plan.args, plan.maxLossBps);
  return bundleTx(d, buildDeleverageBundle({ deployment: d, market, user: h.address }, { ...plan.args, authorization }));
}

/**
 * The step a whole close from a skate9 account takes first (2026-10-29 final F-02): that sale settles UniversalRouter's
 * whole balance of the collateral, so tokens someone parked there are sold with the position and can drag it under its
 * per-unit floor. Right before the close is built it reads the router's balance and, if there is any, sweeps it to
 * `to` (the wallet; anyone may). A wallet's bundle and a partial sale settle exactly what they sell, so they need none;
 * a mirror deployment doesn't sell through the router (readRouterCollateral answers 0 unread).
 *
 * An Earn (vault) market sells through SkateVaultRouter instead. An account whose leg pulls exactly what it sold (v11
 * on a pull router, vaultRouterPulls) needs nothing; any other redeems every share the router holds, and shares
 * parked there can ask the vault for more than it has idle. The router hands any caller of an exact redeem the shares
 * it holds beyond it, as shares, so the wallet redeems a hundredth of a share and takes the rest back unredeemed.
 */
export function sweepFirst(client: PublicClient, d: SkateDeployment, market: SkateMarket, h: Holder, to: Address): TxJob["sweep"] {
  if (h.kind !== "account") return undefined;
  if (market.vault) {
    const router = d.vaultRouter;
    if (!router || vaultRouterPulls(d, holderVersion(d, h))) return undefined;
    // Less than this is dust the close redeems along with the position.
    const sliver = 10n ** BigInt(Math.max(market.collateral.decimals - 2, 0));
    return {
      label: "Clear the vault route",
      hint: `${market.symbol} left there comes to you.`,
      tx: async () => {
        const parked = await client.readContract({ address: market.collateral.address, abi: tokenAbi, functionName: "balanceOf", args: [router] });
        if (parked <= sliver) return null;
        return { to: router, data: encodeFunctionData({ abi: vaultRouterAbi, functionName: "redeem", args: [market.collateral.address, to, sliver, 1n] }) };
      },
    };
  }
  return {
    label: "Clear the swap route",
    hint: `${market.symbol} left there comes to you.`,
    tx: async () => ((await readRouterCollateral(client, d, market)) > 0n ? sweepRouterTx(d, market, to) : null),
  };
}

export function repayTx(d: SkateDeployment, market: SkateMarket, h: Holder, args: RepayArgs, authorization?: SignedAuthorization): TxRequest {
  if (h.kind === "account") return accountRepayTx({ deployment: d, market, account: h }, args);
  return bundleTx(d, buildRepayBundle({ deployment: d, market, user: h.address }, { ...args, authorization }));
}

/** What the preview showed when the user pressed the button: an add refuses to send anything else. */
export interface ShownAdd {
  /** skate9's fee the preview was planned with, in bps. */
  feeBps: number;
  /** USDG the add borrows (a chunk order's in total). */
  borrowAssets: bigint;
  /** Where the position lands. */
  leverage: number;
}

export const FEE_ROSE = "skate9's fee went up. Check the new preview.";
export const PLAN_MOVED = "Prices moved. Check the new preview.";

/** How far a fresh plan may land from the preview before an add is refused, in bps of its borrow and its leverage. */
export const PREVIEW_TOLERANCE_BPS = 100;

/**
 * The fee an add is planned with and signs as its cap (maxFeeBps): today's, refused when it's above the one the
 * preview showed. A scheduled increase that lands after this still makes the account revert (FeeAboveMax).
 */
export function addFeeBps(shown: Pick<ShownAdd, "feeBps">, freshBps: number): number {
  if (freshBps > shown.feeBps) throw new Error(FEE_ROSE);
  return freshBps;
}

/**
 * Refuse an add whose fresh plan borrows, or lands at a leverage, more than PREVIEW_TOLERANCE_BPS off the preview the
 * user approved: a position or price read wrong at send time (a lying or lagging RPC) would otherwise size the borrow
 * on it unseen. A borrow under one whole loan token (`loanDecimals`: USDG's 6 by default) is held to that token (D-07).
 */
export function assertMatchesPreview(shown: ShownAdd, fresh: Pick<ShownAdd, "borrowAssets" | "leverage">, loanDecimals = 6): void {
  const tol = BigInt(PREVIEW_TOLERANCE_BPS);
  const one = 10n ** BigInt(loanDecimals);
  const base = shown.borrowAssets > one ? shown.borrowAssets : one;
  const borrowOff = fresh.borrowAssets > shown.borrowAssets ? fresh.borrowAssets - shown.borrowAssets : shown.borrowAssets - fresh.borrowAssets;
  const levOff = Math.abs(fresh.leverage - shown.leverage) / Math.max(shown.leverage, 1);
  if (borrowOff * 10_000n > base * tol || !(levOff * 10_000 <= PREVIEW_TOLERANCE_BPS)) throw new Error(PLAN_MOVED);
}

/**
 * Re-plan an increase at send time and hold it to the preview: today's fee as its cap (refused above the one shown),
 * and refused when the fresh plan moved past PREVIEW_TOLERANCE_BPS.
 */
export async function planShownIncrease(shown: ShownAdd, p: Parameters<typeof planIncrease>[0]): Promise<IncreasePlan> {
  const plan = await planIncrease({ ...p, tradeFeeBps: addFeeBps(shown, p.tradeFeeBps ?? 0) });
  assertMatchesPreview(shown, { borrowAssets: plan.args.borrowAssets, leverage: plan.preview.metrics.leverage }, p.snap.market.loan.decimals);
  return plan;
}

/** Plain collateral top-up, no borrow and no swap. */
export function supplyTx(d: SkateDeployment, market: SkateMarket, h: Holder, amount: bigint): TxRequest {
  if (h.kind === "account") return accountSupplyCollateralTx({ deployment: d, market, account: h }, amount);
  return bundleTx(d, buildSupplyCollateralBundle(d, market, h.address, amount));
}
