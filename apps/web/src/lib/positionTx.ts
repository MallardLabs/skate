import {
  accountOpenTx,
  accountReduceTx,
  accountRepayTx,
  accountSupplyCollateralTx,
  buildDeleverageBundle,
  buildOpenBundle,
  buildRepayBundle,
  encodeMulticall,
  type Call,
  type DecreasePlan,
  type Holder,
  type IncreasePlan,
  type RepayArgs,
  type SignedAuthorization,
  type SkateDeployment,
  type SkateMarket,
  type TxRequest,
  type WalletState,
} from "@skate/sdk";
import type { Address } from "viem";
import { buildSupplyCollateralBundle } from "./bundles";

/**
 * One place that turns a plan into a transaction for whoever holds the position: the skate9 account (calls it, or
 * deploys it and calls it through the factory) or, for positions from before accounts, the wallet itself (a Bundler3
 * bundle through GeneralAdapter1, with Morpho authorization).
 */

/** Bundler3.multicall(bundle). */
export const bundleTx = (d: SkateDeployment, bundle: Call[]): TxRequest => ({ to: d.bundler3, data: encodeMulticall(bundle) });

/**
 * The contract a holder's transaction goes to, for the line under the button: the account, the factory while the
 * account isn't deployed yet (it deploys and calls it in one go), or Bundler3 for a wallet-held position.
 */
export function txTarget(d: SkateDeployment, h: Holder): { label: string; address: Address } {
  if (h.kind === "wallet") return { label: "Bundler3", address: d.bundler3 };
  if (h.deployed || !d.accounts) return { label: "your skate9 account", address: h.address };
  return { label: "the skate9 factory", address: d.accounts.factory };
}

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

export function repayTx(d: SkateDeployment, market: SkateMarket, h: Holder, args: RepayArgs, authorization?: SignedAuthorization): TxRequest {
  if (h.kind === "account") return accountRepayTx({ deployment: d, market, account: h }, args);
  return bundleTx(d, buildRepayBundle({ deployment: d, market, user: h.address }, { ...args, authorization }));
}

/** Plain collateral top-up, no borrow and no swap. */
export function supplyTx(d: SkateDeployment, market: SkateMarket, h: Holder, amount: bigint): TxRequest {
  if (h.kind === "account") return accountSupplyCollateralTx({ deployment: d, market, account: h }, amount);
  return bundleTx(d, buildSupplyCollateralBundle(d, market, h.address, amount));
}
