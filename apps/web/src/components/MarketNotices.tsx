import type { MarketSnapshot } from "@skate/sdk";
import { Moon } from "lucide-react";
import { useMarketOpensIn } from "../lib/hours";
import { marketMeta } from "../lib/skate";
import { Notice } from "./ui";

/** Shown while the collateral price is frozen: stocks outside market hours, or a lagging feed. */
export function FrozenPriceNotice({ snap, mode, className }: { snap: MarketSnapshot; mode: "open" | "manage"; className?: string }) {
  const sym = snap.market.symbol;
  const kind = marketMeta(sym).kind;
  const opensIn = useMarketOpensIn(kind);
  if (!snap.priceStale) return null;
  const lead =
    kind === "stock"
      ? opensIn
        ? `Market closed, opens in ${opensIn}`
        : `${sym} price frozen until the next update`
      : `${sym} price feed is behind`;
  // A closed stock market still trades on its last close (as Morpho does; see increaseOptions). Any other stale price is
  // a lagging feed: adding leverage waits for it (the SDK's StalePriceError), and exits keep working.
  const body =
    kind === "stock" && opensIn
      ? `Prices are from the last close. ${sym} can jump when the market opens.`
      : mode === "open"
        ? "Opening resumes when the price updates. Closing always works."
        : "Adding leverage resumes when the price updates. Closing always works.";
  return <Notice icon={Moon} lead={lead} body={body} className={className} />;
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
