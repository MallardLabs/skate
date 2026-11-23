import { toHuman } from "@skate/sdk";
import { fmtPrice, fmtToken, fmtUsd } from "../../lib/format";
import type { PnlTone } from "../../lib/pnl";

const sign = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "");

/** "+$412.40" / "−$84.33" (true minus sign). Rounds first, so dust shows as "$0.00", not "−$0.00". */
export const signedUsd = (n: number) => {
  const r = Math.round(n * 100) / 100;
  return `${sign(r)}${fmtUsd(Math.abs(r), { cents: true })}`;
};

/** "+15.9%" / "−9.5%". */
export const signedPct = (n: number, digits = 1) => {
  const r = Number((n * 100).toFixed(digits));
  return `${sign(r)}${Math.abs(r).toFixed(digits)}%`;
};

/** P&L in dollars and percent: flat P&L (lib/pnl's isFlatPnl) is "$0.00" and "0.0%", unsigned. */
export const pnlUsdText = (usd: number, tone: PnlTone) => signedUsd(tone === "flat" ? 0 : usd);
export const pnlPctText = (pct: number, tone: PnlTone) => signedPct(tone === "flat" ? 0 : pct);
/** Green, red, or neutral when flat. */
export const PNL_TEXT: Record<PnlTone, string> = { up: "text-up", down: "text-down", flat: "text-ink-2" };

/** Liquidation prices in stats: whole dollars from $100, cents below, or exactly `digits` decimals ($0.8870). */
export const fmtLiq = (n: number | null, digits?: number) =>
  n === null ? "None" : digits !== undefined ? fmtPrice(n, digits) : fmtUsd(n, { cents: n < 100 });

/** Collateral amount: 2 decimals for whole units, 4 for fractions. */
export const fmtAmount = (raw: bigint, decimals: number) => fmtToken(raw, decimals, raw >= 10n ** BigInt(decimals) ? 2 : 4);

/** A dollar token's amount: whole units from a thousand ("15,878"), cents below. */
export const fmtUnits = (raw: bigint, decimals: number) => fmtToken(raw, decimals, raw >= 1000n * 10n ** BigInt(decimals) ? 0 : 2);

const usdg0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const usdg2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** A raw loan-token amount as "6,024 USDG" (whole units from 1,000) or "84.30 USDC", at the token's decimals (D-07). */
export const fmtUsdg = (raw: bigint, symbol = "USDG", decimals = 6) => {
  const n = toHuman(raw, decimals);
  return `${(Math.abs(n) >= 1000 ? usdg0 : usdg2).format(n)} ${symbol}`;
};

export const fmtHealth = (h: number) => (Number.isFinite(h) ? h.toFixed(2) : "∞");

/** Close to liquidation: a red row, a red ring and a "Reduce risk" notice. */
export const isDanger = (health: number, distance: number | null) => health < 1.1 || (distance !== null && distance < 0.06);
/**
 * A yield loop is priced at its issuer's exchange rate, which a pool sell-off can't move: it's only close when health
 * itself is low (interest outrunning the yield, or the rate written down).
 */
export const isLoopDanger = (health: number) => health < 1.05;
/** Close enough that the liquidation distance turns red. */
export const isWarn = (distance: number | null) => distance !== null && distance < 0.1;

/** The table's columns: position, three figures for a long or four for a loop, then the expand button. */
export const POSITION_COLS = {
  long: "minmax(0,1.6fr) repeat(3,minmax(0,1fr)) 32px",
  loop: "minmax(0,1.6fr) repeat(4,minmax(0,1fr)) 32px",
} as const;
