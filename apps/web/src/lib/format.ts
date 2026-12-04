import { formatUnits } from "viem";

const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 });

export function fmtUsd(n: number | null | undefined, opts: { cents?: boolean; compact?: boolean } = {}): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (opts.compact && Math.abs(n) >= 100_000) return compact.format(n);
  if (opts.cents ?? Math.abs(n) < 1_000) return usd2.format(n);
  return usd0.format(n);
}

const usdFixed = new Map<number, Intl.NumberFormat>();

/** Price with sensible precision for anything from $0.01 to $100k+, or exactly `digits` decimals ($1.0145). */
export function fmtPrice(n: number | null | undefined, digits?: number): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (digits !== undefined) {
    let f = usdFixed.get(digits);
    if (!f) usdFixed.set(digits, (f = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits })));
    return f.format(n);
  }
  return Math.abs(n) >= 10_000 ? usd0.format(n) : usd2.format(n);
}

/** Decimal fraction (0.052) to a percent string (5.20%). */
export function fmtPct(n: number | null | undefined, digits = 2, signed = false): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const s = (n * 100).toFixed(digits);
  return `${signed && n > 0 ? "+" : ""}${s}%`;
}

export function fmtLev(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined) return "—";
  if (!Number.isFinite(n)) return "∞";
  return `${n.toFixed(digits)}×`;
}

/** Raw token amount to a human string with at most `maxFrac` fraction digits. */
export function fmtToken(amount: bigint, decimals: number, maxFrac = 4): string {
  const s = formatUnits(amount, decimals);
  const [i, f = ""] = s.split(".");
  const intPart = BigInt(i!).toLocaleString("en-US");
  const frac = f.slice(0, maxFrac).replace(/0+$/, "");
  return frac ? `${intPart}.${frac}` : intPart;
}

/**
 * fmtToken that never rounds an amount to nothing: under one whole token it keeps two significant digits, so 0.0039
 * cbBTC reads as that and not as "0" (a $200 long's size on the review screen).
 */
export function fmtTokenSized(amount: bigint, decimals: number, maxFrac = 2): string {
  const f = formatUnits(amount, decimals).split(".")[1] ?? "";
  const lead = f.search(/[1-9]/);
  return fmtToken(amount, decimals, lead < 0 ? maxFrac : Math.max(maxFrac, lead + 2));
}

export function fmtDays(d: number | null): string {
  if (d === null || !Number.isFinite(d)) return "never";
  if (d < 1 / 24) return "immediately";
  if (d < 1) return `${Math.max(1, Math.round(d * 24))}h`;
  if (d < 60) return `${d < 10 ? d.toFixed(1) : Math.round(d)} days`;
  if (d < 730) return `${Math.round(d / 30.4)} months`;
  return `${(d / 365).toFixed(1)} years`;
}

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

/** Parse a user-typed decimal ("1,234.5") into a clean string, or "" if invalid. */
export function cleanDecimal(input: string): string {
  const s = input.replace(/,/g, "").trim();
  if (s === "" || s === ".") return s;
  return /^\d*\.?\d*$/.test(s) ? s : "";
}
