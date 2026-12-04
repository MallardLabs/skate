import { Check, ExternalLink, X } from "lucide-react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Hash } from "viem";
import { assertNotReplaced, type ReplacedReason } from "../../lib/tx";
import { isLive, PENDING_MAX_AGE_MS, readPending, removePending, usePendingVersion, type PendingTx } from "../../lib/pendingTx";
import { useNetwork, useRefreshSkate, useSkateClient } from "../../lib/skate";
import { explorerTxUrl } from "../../lib/wagmi";
import { Spinner } from "../ui";

/** How a remembered transaction ended, once its receipt (or a replacement's) came back. */
type Outcome = "done" | "unfinished" | "failed" | "cancelled" | "replaced";

const GREEN = "#5BE49B";
const SPRING = { type: "spring", stiffness: 520, damping: 38, mass: 0.9 } as const;

const META: Record<Outcome | "pending", string> = {
  pending: "Pending",
  done: "Done",
  // An approval landed, but the step after it never ran.
  unfinished: "Not finished, start again",
  failed: "Failed",
  cancelled: "Cancelled",
  replaced: "Replaced",
};

/**
 * Transactions sent from this browser that a reload (or a closed tab) left without a view: a capsule each above the
 * island, pending until the chain answers, then how it went. Only the sent transaction is followed; a job's remaining
 * steps never continue on their own.
 */
export function PendingTxs() {
  const { chainId, address } = useNetwork();
  const client = useSkateClient(chainId);
  const refresh = useRefreshSkate();
  const reduced = useReducedMotion();
  const version = usePendingVersion();
  const [settled, setSettled] = useState<{ tx: PendingTx; outcome: Outcome }[]>([]);

  const waiting = useMemo(
    () => (address ? readPending(chainId, address).filter((x) => !isLive(x.hash)) : []),
    // `version` says when storage (or the live set) changed.
    [chainId, address, version],
  );

  // One watch per hash, for as long as it's remembered and no view on this page follows it.
  const watching = useRef(new Map<Hash, () => void>());
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (!client) return;
    const want = new Set(waiting.map((x) => x.hash));
    for (const [hash, stop] of watching.current) {
      if (!want.has(hash)) {
        stop();
        watching.current.delete(hash);
      }
    }
    for (const tx of waiting) {
      if (watching.current.has(tx.hash)) continue;
      let stopped = false;
      watching.current.set(tx.hash, () => (stopped = true));
      void (async () => {
        while (!stopped) {
          if (Date.now() - tx.at > PENDING_MAX_AGE_MS) {
            // Dropped, or replaced before this page could see by what: nothing to claim either way.
            removePending(tx.chainId, tx.user, tx.hash);
            return;
          }
          let replaced: ReplacedReason | undefined;
          let outcome: Outcome;
          try {
            const r = await client.waitForTransactionReceipt({
              hash: tx.hash,
              timeout: 60_000,
              onReplaced: (x) => void (replaced = x.reason),
            });
            try {
              assertNotReplaced(replaced);
              outcome = r.status !== "success" ? "failed" : tx.rest ? "unfinished" : "done";
            } catch {
              outcome = replaced === "cancelled" ? "cancelled" : "replaced";
            }
          } catch {
            if (!stopped) await new Promise((r) => setTimeout(r, 5_000));
            continue;
          }
          if (stopped) return;
          watching.current.delete(tx.hash);
          removePending(tx.chainId, tx.user, tx.hash);
          setSettled((s) => [...s.filter((x) => x.tx.hash !== tx.hash), { tx, outcome }]);
          void refreshRef.current();
          return;
        }
      })();
    }
  }, [client, waiting]);
  useEffect(() => {
    const all = watching.current;
    return () => {
      all.forEach((stop) => stop());
      all.clear();
    };
  }, []);

  // Done fades away on its own; anything else stays until tapped.
  const dismiss = (hash: Hash) => setSettled((s) => s.filter((x) => x.tx.hash !== hash));
  const doneKey = settled.filter((x) => x.outcome === "done").map((x) => x.tx.hash).join();
  useEffect(() => {
    if (!doneKey) return;
    const id = setTimeout(() => setSettled((s) => s.filter((x) => x.outcome !== "done")), 5_000);
    return () => clearTimeout(id);
  }, [doneKey]);

  const rows = [
    ...waiting.filter((x) => !settled.some((s) => s.tx.hash === x.hash)).map((tx) => ({ tx, outcome: "pending" as const })),
    ...settled.filter((x) => x.tx.chainId === chainId && x.tx.user.toLowerCase() === address?.toLowerCase()),
  ];

  return (
    <AnimatePresence initial={false}>
      {rows.map(({ tx, outcome }) => {
        const url = explorerTxUrl(tx.chainId, tx.hash);
        const meta = META[outcome];
        const tone = outcome === "done" ? GREEN : outcome === "pending" ? "#8A8A93" : "#B4B4BC";
        return (
          <m.div
            key={tx.hash}
            layout
            role="status"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.92, filter: "blur(4px)" }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.92, filter: "blur(4px)" }}
            transition={reduced ? { duration: 0 } : SPRING}
            className="pointer-events-auto flex h-11 max-w-[calc(100vw-24px)] items-center rounded-full bg-black text-white shadow-[0_12px_40px_rgba(0,0,0,0.55)] ring-1 ring-white/10"
          >
            <a
              href={url ?? undefined}
              target="_blank"
              rel="noreferrer noopener"
              aria-label={`${tx.label}: ${meta}. View on explorer`}
              className="flex h-full min-w-0 items-center gap-2.5 pr-4 pl-1.5"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#2A2A30]">
                {outcome === "pending" ? (
                  <Spinner className="text-white" />
                ) : outcome === "done" ? (
                  <Check width={16} height={16} strokeWidth={2.6} style={{ color: GREEN }} aria-hidden />
                ) : (
                  <X width={16} height={16} strokeWidth={2.4} className="text-[#B4B4BC]" aria-hidden />
                )}
              </span>
              <span className="truncate text-sm font-semibold whitespace-nowrap">{tx.label}</span>
              <span className="text-sm font-medium whitespace-nowrap" style={{ color: tone }}>
                {meta}
              </span>
              {url && <ExternalLink width={14} height={14} className="shrink-0 text-[#8A8A93]" aria-hidden />}
            </a>
            {outcome !== "pending" && outcome !== "done" && (
              <button
                type="button"
                onClick={() => dismiss(tx.hash)}
                aria-label="Dismiss"
                className="-ml-2 mr-1.5 grid size-8 shrink-0 place-items-center rounded-full text-[#B4B4BC] transition-colors hover:bg-white/10"
              >
                <X width={16} height={16} aria-hidden />
              </button>
            )}
          </m.div>
        );
      })}
    </AnimatePresence>
  );
}
