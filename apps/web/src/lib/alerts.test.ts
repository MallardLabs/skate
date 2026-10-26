import { describe, expect, it } from "vitest";
import { alertBody, readTrimmable, thresholdFor, trimLine, TRIM_ALERT_MARGIN, YIELD_THRESHOLDS } from "./alerts";

const WAD = 10n ** 18n;
const snap = (symbol: string, lltv: number, preLltv: number | null) =>
  ({
    market: { id: `0x${symbol}`, symbol, params: { lltv: BigInt(Math.round(lltv * 1000)) * (WAD / 1000n) } },
    trims: preLltv === null ? null : { address: `0xtrim${symbol}`, preLltv: BigInt(Math.round(preLltv * 1000)) * (WAD / 1000n) },
  }) as never;

describe("alert levels sit above the trim line (B:L-36)", () => {
  it("knows where trims start: lltv / preLltv", () => {
    expect(trimLine(snap("spUSDG", 0.915, 0.885))).toBeCloseTo(1.0339, 4);
    expect(trimLine(snap("MSTR", 0.625, 0.595))).toBeCloseTo(1.0504, 4);
    expect(trimLine(snap("NVDA", 0.77, null))).toBeNull();
  });

  it("lifts every Earn level and MSTR's lowest above the trim line, by the margin", () => {
    const earnTrims = trimLine(snap("spUSDG", 0.915, 0.885))!;
    for (const level of [1.25, 1.15, 1.05] as const) {
      expect(thresholdFor(level, "spUSDG", earnTrims)).toBeGreaterThanOrEqual(earnTrims + TRIM_ALERT_MARGIN);
    }
    expect(thresholdFor(1.05, "MSTR", trimLine(snap("MSTR", 0.625, 0.595))!)).toBeCloseTo(1.0504 + TRIM_ALERT_MARGIN, 4);
  });

  it("keeps levels already clear of the trim line, and the table without trims", () => {
    expect(thresholdFor(1.25, "NVDA", 1.0405)).toBe(1.25);
    expect(thresholdFor(1.15, "spUSDG")).toBe(YIELD_THRESHOLDS[1]);
    expect(thresholdFor(1.05, "MSTR")).toBe(1.05);
  });

  it("says where trims start when they can act, else where liquidation does", () => {
    expect(alertBody(1.07, 1.0504)).toBe("Below your 1.07 alert. Trims start at 1.05.");
    expect(alertBody(1.15)).toBe("Below your 1.15 alert. Liquidation starts below 1.00.");
  });
});

describe("readTrimmable: which positions trims can reach", () => {
  const MORPHO = "0xmorpho";
  const view = (symbol: string, holder: "account" | "wallet", preLltv: number | null = 0.885) =>
    ({ market: { id: `0x${symbol}`, symbol }, snap: snap(symbol, 0.915, preLltv), holder: { kind: holder, address: `0x${holder}${symbol}` }, position: { collateral: 1n, borrowShares: 1n, debt: 1n } }) as never;
  const client = (answers: Record<string, boolean | Error>) => ({
    readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      const a = answers[`${functionName}:${String(args[0])}`];
      if (a instanceof Error) throw a;
      return a ?? (functionName === "isAuthorized");
    },
  });

  it("counts an account position whose trim contract is authorized and not switched off", async () => {
    const got = await readTrimmable(client({}) as never, MORPHO as never, [view("spUSDG", "account")]);
    expect([...got]).toEqual(["0xspUSDG"]);
  });

  it("skips wallet positions, markets without trims, unauthorized trim contracts and trims turned off", async () => {
    const got = await readTrimmable(
      client({ "isAuthorized:0xaccountMSTR": false, "trimsOff:0xNVDA": true }) as never,
      MORPHO as never,
      [view("cbBTC", "wallet"), view("WETH", "account", null), view("MSTR", "account"), view("NVDA", "account")],
    );
    expect([...got]).toEqual([]);
  });

  it("counts a position whose reads fail: an alert early beats one late", async () => {
    const got = await readTrimmable(client({ "isAuthorized:0xaccountTSLA": new Error("rpc") }) as never, MORPHO as never, [view("TSLA", "account")]);
    expect([...got]).toEqual(["0xTSLA"]);
  });
});
