import { describe, expect, it } from "vitest";
import { fmtTokenSized } from "./format";

describe("fmtTokenSized", () => {
  it("keeps two significant digits of an amount under one token, where two decimals would read as 0", () => {
    // A $200 cbBTC long at about $50,500: 0.0039 cbBTC (8 decimals).
    expect(fmtTokenSized(396_000n, 8)).toBe("0.0039");
    expect(fmtTokenSized(1_234n, 8)).toBe("0.000012");
  });

  it("leaves larger amounts at two decimals, without trailing zeros", () => {
    expect(fmtTokenSized(13_998_900_000_000_000_000n, 18)).toBe("13.99");
    expect(fmtTokenSized(1_000_000_000n, 6)).toBe("1,000");
    expect(fmtTokenSized(250_000n, 6)).toBe("0.25");
    expect(fmtTokenSized(0n, 6)).toBe("0");
  });
});
