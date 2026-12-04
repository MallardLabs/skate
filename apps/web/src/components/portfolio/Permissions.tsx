import { revokeAdapterTx, revokeSuccessorTx, morphoAbi, type TxRequest } from "@skate/sdk";
import { KeyRound } from "lucide-react";
import { encodeFunctionData, type Address } from "viem";
import { cn } from "../../lib/cn";
import {
  permissionOffers,
  useNetwork,
  usePermissions,
  useRefreshSkate,
  useSkateClient,
  useUnpricedHoldings,
  type PermissionOffer,
} from "../../lib/skate";
import { useTxRunner } from "../../lib/tx";

const COPY: Record<PermissionOffer["kind"], { title: string; hint: string }> = {
  account: { title: "Wallet permission still on", hint: "Your skate9 account can manage your wallet's Morpho positions." },
  adapter: { title: "Morpho's adapter still allowed", hint: "It can manage your wallet's Morpho positions until you turn it off." },
  successor: { title: "Old account permission still on", hint: "Your new skate9 account can still take its positions." },
};

/** The wallet transaction that turns an offer's permission off. */
export function offerTx(o: PermissionOffer, morpho: Address, generalAdapter1: Address): TxRequest {
  if (o.kind === "adapter") return revokeAdapterTx({ morpho, generalAdapter1 });
  if (o.kind === "successor") return revokeSuccessorTx(o.from);
  return { to: morpho, data: encodeFunctionData({ abi: morphoAbi, functionName: "setAuthorization", args: [o.account, false] }) };
}

/**
 * Morpho permissions left on that nothing needs any more, each with one button to turn it off from the wallet: an
 * account's permission on the wallet from a move that didn't finish (B:L-16), Morpho's adapter once the wallet holds no
 * position of its own (B:L-20), and an old account's successor permission once its last market has moved (B:L-15).
 * A read that failed says so, as one may still be on (2026-10-29 final F-10).
 */
export function PermissionsStrip({ className }: { className?: string }) {
  const { deployment } = useNetwork();
  const permissions = usePermissions();
  // Every holding, on markets with a price or without: both still move and close through these permissions.
  const holdings = useUnpricedHoldings();
  // A refresh serves the same wallet's last positions meanwhile (never another wallet's): the offers stay up.
  if (!deployment || !permissions.data || !holdings.data) return null;
  const offers = permissionOffers(permissions.data, holdings.data, deployment);
  const unknown = permissions.data.unknown;
  if (!offers.length && !unknown) return null;
  return (
    <div className={cn("flex flex-col gap-2.5", className)}>
      {offers.map((o) => (
        <OfferRow key={o.kind === "account" ? o.account : o.kind === "successor" ? o.from : o.kind} offer={o} />
      ))}
      {unknown && (
        <div className="flex items-center gap-3 rounded-2xl bg-raised px-3.5 py-2.5">
          <KeyRound width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-semibold">Couldn't check your Morpho permissions</p>
            <p className="mt-0.5 text-xs font-medium text-ink-3">One may still be on. Retrying.</p>
          </div>
        </div>
      )}
    </div>
  );
}

function OfferRow({ offer }: { offer: PermissionOffer }) {
  const { chainId, deployment, address } = useNetwork();
  const client = useSkateClient(chainId);
  const refresh = useRefreshSkate();
  const runner = useTxRunner(refresh);
  const active = runner.steps?.find((s) => s.status === "wallet" || s.status === "pending");
  const failed = runner.steps?.find((s) => s.status === "error");
  const turnOff = () => {
    if (!deployment || !client || !address) return;
    void runner.run({
      deployment,
      chainId,
      user: address,
      client,
      submitLabel: "Turn off",
      build: () => offerTx(offer, deployment.morpho, deployment.generalAdapter1),
    });
  };
  const { title, hint } = COPY[offer.kind];
  const label = active ? (active.status === "wallet" ? "Confirm in wallet" : "Turning off…") : failed ? "Try again" : "Turn off";
  return (
    <div className="flex items-center gap-3 rounded-2xl bg-raised px-3.5 py-2.5">
      <KeyRound width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold">{title}</p>
        <p className={cn("mt-0.5 text-xs font-medium", failed ? "text-down" : "text-ink-3")}>{failed?.error ?? hint}</p>
      </div>
      <button
        type="button"
        onClick={turnOff}
        disabled={!!active}
        className="hit-y pointer-coarse:relative h-7 shrink-0 rounded-full bg-ink px-3 text-xs font-semibold text-void transition-colors hover:bg-ink/90 disabled:opacity-60"
      >
        {label}
      </button>
    </div>
  );
}
