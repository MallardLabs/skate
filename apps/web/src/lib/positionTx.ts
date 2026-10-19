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
