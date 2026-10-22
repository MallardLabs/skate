import type { MarketSnapshot } from "@skate/sdk";
import { Moon } from "lucide-react";
import { useMarketOpensIn } from "../lib/hours";
import { marketMeta } from "../lib/skate";
import { Notice } from "./ui";

/**
 * What the frozen-price notice says, or null when there's nothing to say. Adding waits for the price; closing with
 * USDG from the wallet always works (a sale through the pool can be refused when the oracle sits far above it).
 */
export function frozenPriceText(snap: MarketSnapshot, mode: "open" | "manage", opensIn: string | null): { lead: string; body: string } | null {
  const sym = snap.market.symbol;
  const kind = marketMeta(sym).kind;
  const check = snap.openCheck;
  const blocked = check !== null ? check === "stale" || check === "paused" : snap.priceStale;
  if (!blocked && !(snap.priceStale && kind === "stock")) return null;
  const resumes = mode === "open" ? "Opening resumes" : "Adding leverage resumes";
  if (check === "paused") {
    return { lead: `${sym} price paused`, body: `Its issuer paused it for a corporate action. ${resumes} when it's back. Closing with USDG always works.` };
  }
  const lead =
    kind === "stock"
      ? opensIn
        ? `Market closed, opens in ${opensIn}`
        : `${sym} price frozen until the next update`
      : `${sym} price feed is behind`;
  // A closed stock market still trades on its last close (as Morpho does). Past the guard's limit, or any other stale
  // price, the feed is lagging: adding leverage waits for it (the SDK's StalePriceError).
  const body =
    !blocked && kind === "stock"
      ? `Prices are from the last close. ${sym} can jump when the market opens.`
      : `${resumes} when the price updates. Closing with USDG always works.`;
  return { lead, body };
}

/**
 * Shown while the collateral price is frozen (stocks outside market hours, or a lagging feed) or paused by its issuer.
 * Whether opening waits is the account factory's price guard (`openCheck`), the same check the account runs on-chain;
 * a feed that only updates daily (syrupUSDG) is no reason for a notice while the guard accepts it.
 */
export function FrozenPriceNotice({ snap, mode, className }: { snap: MarketSnapshot; mode: "open" | "manage"; className?: string }) {
  const opensIn = useMarketOpensIn(marketMeta(snap.market.symbol).kind);
  const t = frozenPriceText(snap, mode, opensIn);
  if (!t) return null;
  return <Notice icon={Moon} lead={t.lead} body={t.body} className={className} />;
}

/** "Opens 3h 12m" for stock markets outside the session. Plain text: no capsule. */
export function MarketHoursChip({ symbol, className }: { symbol: string; className?: string }) {
  const opensIn = useMarketOpensIn(marketMeta(symbol).kind);
  if (!opensIn) return null;
  return (
    <span className={"inline-flex items-center gap-1 text-xs font-semibold whitespace-nowrap text-ink-2 " + (className ?? "")}>
      <Moon width={12} height={12} aria-hidden />
      <span className="num">Opens {opensIn}</span>
    </span>
  );
}
