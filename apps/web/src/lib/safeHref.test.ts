import { describe, expect, it } from "vitest";
import { safeHref } from "./safeHref";

describe("safeHref (A:H667)", () => {
  it("keeps http(s) links", () => {
    expect(safeHref("https://app.hyperliquid.xyz/trade/BTC")).toBe("https://app.hyperliquid.xyz/trade/BTC");
    expect(safeHref("http://example.com/a")).toBe("http://example.com/a");
  });

  it("drops every other scheme, however it's written", () => {
    for (const h of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "\u0000javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "tg://resolve?domain=x",
      "file:///etc/passwd",
      "",
    ])
      expect(safeHref(h), JSON.stringify(h)).toBeNull();
  });

  it("allows same-site paths and anchors only when asked", () => {
    for (const h of ["/terms", "#3-fees", "privacy", "./privacy", "/docs?x=1"]) {
      expect(safeHref(h, { relative: true }), h).toBe(h);
      expect(safeHref(h), h).toBeNull();
    }
  });

  it("treats a protocol-relative URL as external", () => {
    expect(safeHref("//evil.example/x", { relative: true })).toBeNull();
  });
});
