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

  it("treats a protocol-relative URL as external, with slashes or backslashes", () => {
    // Browsers read a backslash as a slash in http(s) URLs: each of these is https://evil.example/ on an https page.
    for (const h of ["//evil.example/x", "\\\\evil.example", "/\\evil.example", "\\/evil.example", " \\/evil.example"]) {
      expect(new URL(h, "https://skate.example/privacy").host, h).toBe("evil.example");
      expect(safeHref(h, { relative: true }), h).toBeNull();
    }
  });
});
