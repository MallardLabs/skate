import { marketLabel } from "@skate/sdk";
import { ChevronDown } from "lucide-react";
import { AnimatePresence, LayoutGroup, m, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { fmtUsd } from "../../lib/format";
import { useViewNetwork } from "../../lib/network";
import { clock, useCancelOrder, useNowS, useOrders, type IslandOrder } from "../../lib/orders";
import { AssetMark } from "../ui";
import { PendingTxs } from "./PendingTxs";

/**
 * The island: chunk orders fill in the background, so after signing the order shrinks into a black capsule at the
 * bottom of the screen and the widget is free again. A ring around the token shows progress. Tap it and it morphs
 * into a small card (springs, like the iPhone's Dynamic Island); tap again and it folds back. Done fades away on its
 * own; stopped (or ended, how unknown) stays until tapped. Older accounts' orders that can't be read say so. Above it,
 * any transaction a reload left pending (PendingTxs).
 */

/** Island colors are fixed: it's black in light and dark mode alike, like the hardware it borrows from. */
const GREEN = "#5BE49B";
const SPRING = { type: "spring", stiffness: 520, damping: 38, mass: 0.9 } as const;
const SOFT = { type: "spring", stiffness: 380, damping: 32 } as const;

const lev = (o: IslandOrder) => (o.lev ? `${Number(o.lev.toFixed(2))}× ${marketLabel(o.market)}` : marketLabel(o.market));

/** Token with a progress ring: white while filling, grey while paused, green when done. */
function Ring({ o, size }: { o: IslandOrder; size: number }) {
  const stroke = size >= 48 ? 3.5 : 3;
  const r = (size - stroke) / 2;
  const progress = o.total > 0 ? o.filled / o.total : 0;
  const color = o.status === "done" ? GREEN : o.status === "filling" ? "#FFFFFF" : "#8A8A93";
  const inner = Math.round(size * (size >= 48 ? 0.72 : 0.69));
  return (
    <m.span layout="position" className="relative grid shrink-0 place-items-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="absolute inset-0 -rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#2A2A30" strokeWidth={stroke} />
        <m.circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          initial={false}
          animate={{ pathLength: o.status === "done" ? 1 : progress, stroke: color }}
          transition={SOFT}
        />
      </svg>
      <AssetMark symbol={o.market.symbol} size={inner} />
    </m.span>
  );
}

function compactMeta(o: IslandOrder, now: number): { text: string; tone?: "green" | "dim" } {
  if (o.status === "done") return { text: o.saving && o.saving >= 1 ? `Saved ${fmtUsd(o.saving, { cents: o.saving < 10 })}` : "Done", tone: "green" };
  if (o.status === "stopped") return { text: "Stopped", tone: "dim" };
  if (o.status === "ended") return { text: "Ended", tone: "dim" };
  if (o.status === "paused") return { text: "Paused", tone: "dim" };
  return { text: clock(Math.max(0, (o.doneAt ?? now) - now)) };
}

/** The compact capsule's contents. */
function Compact({ orders, now }: { orders: IslandOrder[]; now: number }) {
  const first = orders[0]!;
  if (orders.length > 1) {
    const live = orders.filter((o) => o.doneAt !== null);
    const soonest = live.length ? Math.min(...live.map((o) => o.doneAt!)) : null;
    return (
      <>
        <m.span layout="position" className="flex shrink-0 items-center">
          {orders.slice(0, 2).map((o, i) => (
            <span key={o.key} className={cn("rounded-full ring-2 ring-black", i > 0 && "-ml-2.5")}>
              <AssetMark symbol={o.market.symbol} size={24} />
            </span>
          ))}
        </m.span>
        <m.span layout="position" className="text-sm font-semibold text-white">
          {orders.length} orders
        </m.span>
        {soonest !== null && (
          <m.span layout="position" className="num text-sm font-medium text-[#8A8A93]">
            {clock(Math.max(0, soonest - now))}
          </m.span>
        )}
      </>
    );
  }
  const meta = compactMeta(first, now);
  return (
    <>
      <Ring o={first} size={32} />
      <m.span layout="position" className="text-sm font-semibold whitespace-nowrap text-white">
        {lev(first)}
      </m.span>
      <AnimatePresence mode="popLayout" initial={false}>
        <m.span
          key={meta.text.startsWith("Saved") ? "saved" : first.status === "filling" ? "clock" : meta.text}
          layout="position"
          initial={{ opacity: 0, y: 6, filter: "blur(3px)" }}
          animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
          exit={{ opacity: 0, y: -6, filter: "blur(3px)" }}
          transition={{ duration: 0.22 }}
          className="num text-sm font-medium whitespace-nowrap"
          style={{ color: meta.tone === "green" ? GREEN : meta.tone === "dim" ? "#B4B4BC" : "#8A8A93" }}
        >
          {meta.text}
        </m.span>
      </AnimatePresence>
    </>
  );
}

/** The line under an order's title in the open card: time left, why it waits, or how it ended and what came back. */
export function orderSub(o: IslandOrder, now: number): string {
  if (o.status === "filling") return `${clock(Math.max(0, (o.doneAt ?? now) - now))} left`;
  if (o.status === "paused") return o.why ?? "Paused until the price moves";
  if (o.status === "done") return "Done";
  // No OrderEnded could be read: how far it got is what was last seen, and nothing is claimed about the rest.
  if (o.status === "ended") return `Ended at ${o.filled} of ${o.total}`;
  const back = o.refunded ? `, ${fmtUsd(o.refunded)} returned` : "";
  return `Stopped at ${o.filled} of ${o.total}${back}`;
}

/** One order inside the open card: ring, title, time, what's filled and saved, and Cancel. */
function OrderCard({ o, now, onCollapse, onDismiss }: { o: IslandOrder; now: number; onCollapse: () => void; onDismiss: () => void }) {
  const live = o.status === "filling" || o.status === "paused";
  const { state, error, cancel } = useCancelOrder(o, onCollapse);
  const sub = orderSub(o, now);
  const saved = o.saving === null ? null : o.status === "done" ? o.saving : (o.saving * o.filled) / Math.max(o.total, 1);
  return (
    <div className="flex flex-col gap-[18px]">
      <div className="flex items-center gap-3.5">
        <Ring o={o} size={56} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[17px] font-semibold text-white">{lev(o)}</p>
          <p className="num mt-0.5 text-[13px] font-medium text-[#8A8A93]">{sub}</p>
        </div>
        <button
          type="button"
          onClick={onCollapse}
          aria-label="Fold the island"
          className="hit pointer-coarse:relative grid size-8 place-items-center rounded-full text-[#B4B4BC] transition-colors hover:bg-white/10"
        >
          <ChevronDown width={20} height={20} aria-hidden />
        </button>
      </div>
      <dl className="grid grid-cols-2 gap-3">
        <div>
          <dt className="text-[13px] font-medium text-[#8A8A93]">Filled</dt>
          <dd className="num mt-0.5 text-[17px] font-semibold text-white">{fmtUsd(o.filledUsd, { cents: false })}</dd>
        </div>
        <div>
          <dt className="text-[13px] font-medium text-[#8A8A93]">Saved</dt>
          <dd className="num mt-0.5 text-[17px] font-semibold" style={{ color: GREEN }}>
            {saved === null ? "—" : fmtUsd(saved, { cents: saved < 10 })}
          </dd>
        </div>
      </dl>
      {live ? (
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => void cancel()}
            disabled={state === "wallet" || state === "pending"}
            className="h-10 w-full rounded-full border border-white/20 text-sm font-semibold text-white transition-colors hover:bg-white/10 disabled:opacity-60"
          >
            {state === "wallet" ? "Confirm in wallet" : state === "pending" ? "Cancelling…" : state === "error" ? "Try again" : "Cancel"}
          </button>
          {state === "error" && error && (
            <p role="alert" className="text-center text-[13px] leading-snug font-medium text-[#B4B4BC]">
              {error}
            </p>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={onDismiss}
          className="h-10 w-full rounded-full border border-white/20 text-sm font-semibold text-white transition-colors hover:bg-white/10"
        >
          Done
        </button>
      )}
    </div>
  );
}

/**
 * The island, on the views that trade. The read-only Mainnet view reads the testnet's orders but must never prompt the
 * wallet, and Cancel would switch it to the testnet and sign: no island there (2026-10-29 final F-12).
 */
export function ChunkIsland() {
  return useViewNetwork() === "mainnet" ? null : <Island />;
}

function Island() {
  const { orders, dismiss, unread } = useOrders();
  const now = useNowS();
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  // A pop when something changes (a chunk fills, the order pauses or finishes), like the island acknowledging it.
  const signature = orders.map((o) => `${o.key}:${o.status}:${o.filled}`).join("|");
  const [pulse, setPulse] = useState(0);
  useEffect(() => setPulse((p) => p + 1), [signature]);
  useEffect(() => {
    if (orders.length === 0) setOpen(false);
  }, [orders.length]);

  const transition = reduced ? { duration: 0 } : SPRING;
  return (
    <div
      // Phones: above the floating tab bar. Desktop: near the bottom edge.
      className="pointer-events-none fixed inset-x-0 z-[35] flex flex-col items-center gap-2 px-3 [--island-offset:58px] md:[--island-offset:8px]"
      style={{ bottom: "calc(max(16px, env(safe-area-inset-bottom)) + var(--island-offset))" }}
    >
      <LayoutGroup>
        <PendingTxs />
        <AnimatePresence>
          {(orders.length > 0 || unread) && (
            <m.div
              key="island"
              layout
              role="status"
              aria-live="polite"
              // Arrives from where the widget was: large and soft above, shrinking into the capsule.
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: -160, scale: 1.5, filter: "blur(8px)" }}
              animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, y: 30, scale: 0.85, filter: "blur(6px)" }}
              transition={transition}
              style={{ borderRadius: open ? 28 : 999 }}
              className="pointer-events-auto overflow-hidden bg-black text-white shadow-[0_12px_40px_rgba(0,0,0,0.55)] ring-1 ring-white/10"
            >
              <m.div key={pulse} initial={false} animate={reduced ? undefined : { scale: [1, 1.035, 1] }} transition={{ duration: 0.35 }}>
                <AnimatePresence mode="popLayout" initial={false}>
                  {orders.length === 0 ? (
                    // Nothing to open: only that older accounts' orders couldn't be read.
                    <m.p key="unread" layout className="flex h-11 items-center px-4 text-sm font-medium whitespace-nowrap text-[#B4B4BC]">
                      {unread}
                    </m.p>
                  ) : open ? (
                    <m.div
                      key="open"
                      layout
                      initial={{ opacity: 0, scale: 0.92, filter: "blur(6px)" }}
                      animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                      exit={{ opacity: 0, scale: 0.92, filter: "blur(6px)" }}
                      transition={transition}
                      className="flex w-[min(320px,calc(100vw-24px))] flex-col gap-5 p-5"
                    >
                      {orders.map((o, i) => (
                        <div key={o.key} className={cn(i > 0 && "border-t border-white/10 pt-5")}>
                          <OrderCard o={o} now={now} onCollapse={() => setOpen(false)} onDismiss={() => dismiss(o.key)} />
                        </div>
                      ))}
                      {unread && <p className="border-t border-white/10 pt-4 text-[13px] font-medium text-[#8A8A93]">{unread}</p>}
                    </m.div>
                  ) : (
                    <m.button
                      key="compact"
                      layout
                      type="button"
                      onClick={() => setOpen(true)}
                      aria-label="Open the order"
                      initial={{ opacity: 0, scale: 0.92, filter: "blur(4px)" }}
                      animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                      exit={{ opacity: 0, scale: 0.92, filter: "blur(4px)" }}
                      transition={transition}
                      className="flex h-11 items-center gap-2.5 py-1.5 pr-4 pl-1.5"
                    >
                      <Compact orders={orders} now={now} />
                    </m.button>
                  )}
                </AnimatePresence>
              </m.div>
            </m.div>
          )}
        </AnimatePresence>
      </LayoutGroup>
    </div>
  );
}
