import type { Holder, SkateDeployment } from "@skate/sdk";
import { cn } from "../lib/cn";
import { shortAddr } from "../lib/format";
import { txTarget } from "../lib/positionTx";
import { explorerAddressUrl } from "../lib/wagmi";

/** One quiet line under an action button: the contract the transaction goes to, with an explorer link. */
export function SendsTo({
  chainId,
  deployment,
  holder,
  className,
}: {
  chainId: number;
  deployment: SkateDeployment | null | undefined;
  holder: Holder | null | undefined;
  className?: string;
}) {
  if (!deployment || !holder) return null;
  const { label, address } = txTarget(deployment, holder);
  const url = explorerAddressUrl(chainId, address);
  const addr = <span className="num">{shortAddr(address)}</span>;
  return (
    <p className={cn("text-center text-xs leading-snug font-medium text-ink-3", className)}>
      Sends to {label}{" "}
      {url ? (
        <a href={url} target="_blank" rel="noreferrer noopener" title={address} className="text-ink-2 hover:text-ink hover:underline">
          {addr}
        </a>
      ) : (
        addr
      )}
    </p>
  );
}
