import type { MarketSnapshot } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, Moon } from "lucide-react";
import { parseAbi } from "viem";
import { useMarketOpensIn, type Closure } from "../lib/hours";
import {
  marketMeta,
  skateKeys,
  useFeeSchedule,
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
 * skate9's fee on this market goes up on a date the factory already holds (an increase always waits FEE_DELAY, so
 * every user sees it coming). Shown where new money goes in; adds signed before it lands keep today's fee as their cap.
 */
export function FeeRiseNotice({ snap, className }: { snap: MarketSnapshot; className?: string }) {
  const schedule = useFeeSchedule();
  const rise = feeRise(schedule.data?.[snap.market.symbol], snap);
  if (!rise) return null;
  return <Notice icon={CalendarClock} lead={feeRiseText(rise)} className={className} />;
}

/** The same for a position in an older account: its own factory's schedule, which its reduces and closes pay. */
export function HolderFeeRiseNotice({ view, className }: { view: PositionView; className?: string }) {
  const schedule = useHolderFeeSchedule(view);
  const rise = feeRise(schedule.data, { tradeFeeBps: view.tradeFeeBps ?? 0, timestamp: view.snap.timestamp });
  if (!rise) return null;
  return <Notice icon={CalendarClock} lead={feeRiseText(rise)} className={className} />;
}

/**
 * What the frozen-price notice says, or null when there's nothing to say. A stock market is closed when the session
 * calendar says so (`opensIn`, with the factory's holidays), not when its feed is old: mainnet's stock feeds can go most
 * of a day between rounds in session. A price past its heartbeat (`priceStale`) is frozen. Adding waits for a stale or
 * paused price; closing with USDG from the wallet always works (a sale through the pool can be refused when the oracle
 * sits far above it).
 */
export function frozenPriceText(snap: MarketSnapshot, mode: "open" | "manage", opensIn: string | null): { lead: string; body: string } | null {
  const sym = snap.market.symbol;
  const kind = marketMeta(sym).kind;
  const check = snap.openCheck;
  const blocked = check !== null ? check === "stale" || check === "paused" : snap.priceStale;
  const closed = kind === "stock" && opensIn !== null;
  if (!blocked && !closed && !(snap.priceStale && kind === "stock")) return null;
  const resumes = mode === "open" ? "Opening resumes" : "Adding leverage resumes";
  if (check === "paused") {
    return { lead: `${sym} price paused`, body: `Its issuer paused it for a corporate action. ${resumes} when it's back. Closing with ${snap.market.loan.symbol} always works.` };
  }
  const lead = closed ? `Market closed, opens in ${opensIn}` : kind === "stock" ? `${sym} price frozen until the next update` : `${sym} price feed is behind`;
  // A closed stock market still trades on its last close (as Morpho does). Past the guard's limit, or any other stale
  // price, the feed is lagging: adding leverage waits for it (the SDK's StalePriceError).
  const body = blocked
    ? `${resumes} when the price updates. Closing with ${snap.market.loan.symbol} always works.`
    : closed
      ? `Prices are from the last close. ${sym} can jump when the market opens.`
      : `Its last price is over a day old. ${sym} can jump when it updates.`;
  return { lead, body };
}

const CLOSURES_ABI = parseAbi(["function closures() view returns ((uint40 from, uint40 until)[])"]);
const NO_CLOSURES: readonly Closure[] = [];

/** The current factory's holiday closures (v9 and later); none before v9, or while they can't be read. */
function useClosures(): readonly Closure[] {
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
  return q.data ?? NO_CLOSURES;
}

/**
 * Shown while the collateral price is frozen (stocks outside market hours, or a lagging feed) or paused by its issuer.
 * Whether opening waits is the account factory's price guard (`openCheck`), the same check the account runs on-chain;
 * a feed that only updates daily (syrupUSDG) is no reason for a notice while the guard accepts it.
 */
export function FrozenPriceNotice({ snap, mode, className }: { snap: MarketSnapshot; mode: "open" | "manage"; className?: string }) {
  const opensIn = useMarketOpensIn(marketMeta(snap.market.symbol).kind, useClosures());
  const t = frozenPriceText(snap, mode, opensIn);
  if (!t) return null;
  return <Notice icon={Moon} lead={t.lead} body={t.body} className={className} />;
}

/** "Opens 3h 12m" for stock markets outside the session. Plain text: no capsule. */
export function MarketHoursChip({ symbol, className }: { symbol: string; className?: string }) {
  const opensIn = useMarketOpensIn(marketMeta(symbol).kind, useClosures());
  if (!opensIn) return null;
  return (
    <span className={"inline-flex items-center gap-1 text-xs font-semibold whitespace-nowrap text-ink-2 " + (className ?? "")}>
      <Moon width={12} height={12} aria-hidden />
      <span className="num">Opens {opensIn}</span>
    </span>
  );
}
