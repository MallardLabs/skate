import type { MarketSnapshot } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, Moon } from "lucide-react";
import { parseAbi } from "viem";
import { useMarketOpensIn, type Closure } from "../lib/hours";
import {
  marketMeta,
  skateKeys,
  snapFeeSchedule,
  useHolderFeeSchedule,
  useNetwork,
  useSkateClient,
  type FeeSchedule,
  type PositionView,
} from "../lib/skate";
import { Notice } from "./ui";

/** A scheduled increase of skate9's fee on a market, not yet in force at the snapshot's block. */
export function feeRise(s: FeeSchedule | null | undefined, snap: Pick<MarketSnapshot, "tradeFeeBps" | "timestamp">): { bps: number; from: number } | null {
  if (!s || s.nextFeeFrom <= Number(snap.timestamp) || s.nextFeeBps <= snap.tradeFeeBps) return null;
  return { bps: s.nextFeeBps, from: s.nextFeeFrom };
}

/** "Fee rises to 0.2% on Oct 30", in the viewer's time zone unless one is given. */
export const feeRiseText = (r: { bps: number; from: number }, timeZone?: string) =>
  `Fee rises to ${Number((r.bps / 100).toFixed(2))}% on ${new Date(r.from * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone })}`;

/**
 * What the fee notice says: a rise that's coming (feeRiseText), or that the schedule couldn't be read (null), which
 * isn't "no rise" (2026-10-29 final F-10). Nothing while it isn't known yet (undefined) or nothing rises.
 */
export function feeNoticeText(s: FeeSchedule | null | undefined, snap: Pick<MarketSnapshot, "tradeFeeBps" | "timestamp">, timeZone?: string): string | null {
  if (s === null) return "Couldn't check for fee changes.";
  const rise = feeRise(s, snap);
  return rise ? feeRiseText(rise, timeZone) : null;
}

/**
 * skate9's fee on this market goes up on a date the factory already holds (an increase always waits FEE_DELAY, so
 * every user sees it coming). Shown where new money goes in; adds signed before it lands keep today's fee as their cap.
 * The current factory's schedule comes with the snapshot, read at its block.
 */
export function FeeRiseNotice({ snap, className }: { snap: MarketSnapshot; className?: string }) {
  const text = feeNoticeText(snapFeeSchedule(snap), snap);
  if (!text) return null;
  return <Notice icon={CalendarClock} lead={text} className={className} />;
}

/** The same for a position in an older account: its own factory's schedule, which its reduces and closes pay. */
export function HolderFeeRiseNotice({ view, className }: { view: PositionView; className?: string }) {
  const schedule = useHolderFeeSchedule(view);
  const text = feeNoticeText(schedule.isError ? null : schedule.data, { tradeFeeBps: view.tradeFeeBps ?? 0, timestamp: view.snap.timestamp });
  if (!text) return null;
  return <Notice icon={CalendarClock} lead={text} className={className} />;
}

/**
 * What the frozen-price notice says, or null when there's nothing to say. A stock market is closed when the session
 * calendar says so (`opensIn`, with the factory's holidays), not when its feed is old: mainnet's stock feeds can go most
 * of a day between rounds in session. A price past its heartbeat (`priceStale`) is frozen. Adding waits for a stale or
 * paused price; closing with USDG from the wallet always works (a sale through the pool can be refused when the oracle
 * sits far above it). The open check's other answers say what they are: the pool too far under the price, or another
 * refusal (2026-10-29 final N-4). One that couldn't be read, or a stock's holidays that couldn't be (`hoursKnown`
 * false), say so (F-10).
 */
export function frozenPriceText(
  snap: MarketSnapshot,
  mode: "open" | "manage",
  opensIn: string | null,
  hoursKnown = true,
): { lead: string; body: string } | null {
  const sym = snap.market.symbol;
  const kind = marketMeta(sym).kind;
  const check = snap.openCheck;
  const loan = snap.market.loan.symbol;
  const resumes = mode === "open" ? "Opening resumes" : "Adding leverage resumes";
  if (check === "paused") {
    return { lead: `${sym} price paused`, body: `Its issuer paused it for a corporate action. ${resumes} when it's back. Closing with ${loan} always works.` };
  }
  if (check === "unknown") return { lead: `Couldn't check ${sym}'s price`, body: `${resumes} once it can. Closing with ${loan} always works.` };
  if (check === "pool") return { lead: `${sym}'s pool is far under its price`, body: `${resumes} when it catches up. Closing with ${loan} always works.` };
  if (check === "refused") return { lead: `${sym} isn't taking new money right now`, body: `${resumes} when it does. Closing with ${loan} always works.` };
  const blocked = check !== null ? check === "stale" : snap.priceStale;
  const closed = kind === "stock" && opensIn !== null;
  if (!blocked && !closed && !(snap.priceStale && kind === "stock")) {
    return kind === "stock" && !hoursKnown ? { lead: `Couldn't check ${sym}'s market hours`, body: "It may be closed for a holiday." } : null;
  }
  const lead = closed ? `Market closed, opens in ${opensIn}` : kind === "stock" ? `${sym} price frozen until the next update` : `${sym} price feed is behind`;
  // A closed stock market still trades on its last close (as Morpho does). Past the guard's limit, or any other stale
  // price, the feed is lagging: adding leverage waits for it (the SDK's StalePriceError).
  const body = blocked
    ? `${resumes} when the price updates. Closing with ${loan} always works.`
    : closed
      ? `Prices are from the last close. ${sym} can jump when the market opens.`
      : `Its last price is over a day old. ${sym} can jump when it updates.`;
  return { lead, body };
}

const CLOSURES_ABI = parseAbi(["function closures() view returns ((uint40 from, uint40 until)[])"]);
const NO_CLOSURES: readonly Closure[] = [];

/**
 * The current factory's holiday closures (v9 and later); none before v9 or while they load, and null when the read
 * failed: the holidays are then unknown, not none (2026-10-29 final F-10).
 */
function useClosures(): readonly Closure[] | null {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const v9 = (deployment?.accounts?.version ?? 0) >= 9;
  const q = useQuery({
    queryKey: [...skateKeys.all(chainId), "closures"],
    enabled: v9 && !!client,
    staleTime: 10 * 60_000,
    queryFn: async (): Promise<Closure[]> =>
      (await client!.readContract({ address: deployment!.accounts!.factory, abi: CLOSURES_ABI, functionName: "closures" })).map((c) => ({
        from: c.from,
        until: c.until,
      })),
  });
  if (q.data) return q.data;
  return q.isError ? null : NO_CLOSURES;
}

/**
 * Shown while the collateral price is frozen (stocks outside market hours, or a lagging feed) or paused by its issuer.
 * Whether opening waits is the account factory's price guard (`openCheck`), the same check the account runs on-chain;
 * a feed that only updates daily (syrupUSDG) is no reason for a notice while the guard accepts it.
 */
export function FrozenPriceNotice({ snap, mode, className }: { snap: MarketSnapshot; mode: "open" | "manage"; className?: string }) {
  const closures = useClosures();
  const opensIn = useMarketOpensIn(marketMeta(snap.market.symbol).kind, closures ?? NO_CLOSURES);
  const t = frozenPriceText(snap, mode, opensIn, closures !== null);
  if (!t) return null;
  return <Notice icon={Moon} lead={t.lead} body={t.body} className={className} />;
}

/** "Opens 3h 12m" for stock markets outside the session, "Hours unknown" when the holidays couldn't be read. Plain text: no capsule. */
export function MarketHoursChip({ symbol, className }: { symbol: string; className?: string }) {
  const kind = marketMeta(symbol).kind;
  const closures = useClosures();
  const opensIn = useMarketOpensIn(kind, closures ?? NO_CLOSURES);
  const text = opensIn ? `Opens ${opensIn}` : kind === "stock" && closures === null ? "Hours unknown" : null;
  if (!text) return null;
  return (
    <span className={"inline-flex items-center gap-1 text-xs font-semibold whitespace-nowrap text-ink-2 " + (className ?? "")}>
      <Moon width={12} height={12} aria-hidden />
      <span className="num">{text}</span>
    </span>
  );
}
