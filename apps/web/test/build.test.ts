// What a production build ships: the static-asset headers, and nothing that only belongs in development.
// Builds once into a temp dir (about 25 s).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = join(__dirname, "..");
let out = "";

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "skate9-web-build-"));
  execFileSync(process.execPath, [join(root, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], {
    cwd: root,
    stdio: "pipe",
  });
}, 240_000);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

describe("_headers (B:L-42, A:H666)", () => {
  const headers = () => readFileSync(join(out, "_headers"), "utf8");
  const policy = (name: string) =>
    headers()
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`))
      ?.slice(name.length + 1)
      .trim();

  it("ships with the build and covers every path", () => {
    expect(headers().split("\n").find((l) => l.trim() && !l.startsWith("#"))).toBe("/*");
  });

  it("refuses framing now", () => {
    expect(policy("X-Frame-Options")).toBe("DENY");
    expect(policy("Content-Security-Policy")).toBe("frame-ancestors 'none'");
  });

  it("sets nosniff, the referrer policy and a permissions policy", () => {
    expect(policy("X-Content-Type-Options")).toBe("nosniff");
    expect(policy("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(policy("Permissions-Policy")).toMatch(/camera=\(\)/);
  });

  it("doesn't isolate the opener (Coinbase Wallet popups need it)", () => {
    expect(policy("Cross-Origin-Opener-Policy")).toBeUndefined();
  });

  it("reports a full policy that allows each page's inline theme script by hash", () => {
    const csp = policy("Content-Security-Policy-Report-Only") ?? "";
    const directive = (d: string) => csp.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${d} `)) ?? "";
    const pages = files(out).filter((f) => f.endsWith(".html"));
    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) {
      for (const [, body] of readFileSync(page, "utf8").matchAll(/<script>([\s\S]*?)<\/script>/g)) {
        const hash = `'sha256-${createHash("sha256").update(body!).digest("base64")}'`;
        expect(directive("script-src"), page).toContain(hash);
      }
    }
    expect(directive("script-src")).not.toContain("unsafe-inline");
    expect(directive("frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive("object-src")).toBe("object-src 'none'");
    for (const host of [
      "https://rpc.testnet.chain.robinhood.com",
      "https://rpc.mainnet.chain.robinhood.com",
      "https://skate-worker.mallard.workers.dev",
      "https://fapi.binance.com",
      "https://api.bitget.com",
      "wss://relay.walletconnect.org",
      "https://rpc.walletconnect.org",
    ])
      expect(directive("connect-src")).toContain(host);
  });
});
