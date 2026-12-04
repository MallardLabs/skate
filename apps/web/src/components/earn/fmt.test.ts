import { describe, expect, it } from "vitest";
import { fmtYearly, fmtYearlyShort } from "./fmt";

describe("the glance's yearly amount", () => {
  it("in full while it fits", () => {
    expect(fmtYearly(4.123)).toBe("$4.12/yr");
    expect(fmtYearly(657.4)).toBe("$657/yr");
    expect(fmtYearly(6_576_555)).toBe("$6,576,555/yr");
  });

  it("short once it doesn't", () => {
    expect(fmtYearlyShort(6_576_555)).toBe("$6.6M/yr");
    expect(fmtYearlyShort(12_345)).toBe("$12.3K/yr");
    expect(fmtYearlyShort(1_671)).toBe("$1.7K/yr");
    expect(fmtYearlyShort(-2_400_000)).toBe("-$2.4M/yr");
    // Nothing to shorten under a thousand.
    expect(fmtYearlyShort(929.4)).toBe("$929/yr");
  });
});
