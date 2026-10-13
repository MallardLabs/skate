const minus = (n: number) => (n < 0 ? "−" : "");

/** An APY with one decimal: "8.2%", "−1.4%" (true minus). */
export const fmtApy = (n: number) => `${minus(n)}${Math.abs(n * 100).toFixed(1)}%`;

/** The same, always signed: "+8.2%", "−1.4%". */
export const fmtApySigned = (n: number) => `${n >= 0 ? "+" : ""}${fmtApy(n)}`;

/** A rate with two decimals for the stats: "6.25%". */
export const fmtRate = (n: number) => (Number.isFinite(n) ? `${minus(n)}${Math.abs(n * 100).toFixed(2)}%` : "None");

/** A rate on an axis or in a tooltip, without trailing zeros: "4.2%", "10%". */
export const fmtRateShort = (n: number) => `${Number((n * 100).toFixed(2))}%`;
