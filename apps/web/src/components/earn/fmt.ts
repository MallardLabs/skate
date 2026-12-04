import { fmtUsd } from "../../lib/format";

const minus = (n: number) => (n < 0 ? "−" : "");

/** An APY with one decimal: "8.2%", "−1.4%" (true minus). */
export const fmtApy = (n: number) => `${minus(n)}${Math.abs(n * 100).toFixed(1)}%`;

/** The same, always signed: "+8.2%", "−1.4%". */
export const fmtApySigned = (n: number) => `${n >= 0 ? "+" : ""}${fmtApy(n)}`;

/** A rate with two decimals for the stats: "6.25%". */
export const fmtRate = (n: number) => (Number.isFinite(n) ? `${minus(n)}${Math.abs(n * 100).toFixed(2)}%` : "None");

/** A rate on an axis or in a tooltip, without trailing zeros: "4.2%", "10%". */
export const fmtRateShort = (n: number) => `${Number((n * 100).toFixed(2))}%`;

const usdShort = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });

/** What a deposit earns in a year: "$4.12/yr", "$6,577/yr". */
export const fmtYearly = (n: number) => `${fmtUsd(n, { cents: Math.abs(n) < 10 })}/yr`;

/** The same, short, for when the full amount doesn't fit: "$6.6M/yr", "$12.3K/yr". */
export const fmtYearlyShort = (n: number) => (Math.abs(n) < 1_000 ? fmtYearly(n) : `${usdShort.format(n)}/yr`);
