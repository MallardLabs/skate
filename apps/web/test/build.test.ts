// What a production build ships: the static-asset headers, and nothing that only belongs in development.
// Builds once into a temp dir (about 25 s).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseSepolia, robinhoodMainnet, robinhoodTestnet } from "@skate/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const vite = join(root, "node_modules/vite/bin/vite.js");
let out = "";

/** The shell's env, minus vitest's NODE_ENV=test (a build under it isn't a production build). */
const buildEnv = (extra: Record<string, string>) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.NODE_ENV;
  return env;
};

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "skate9-web-build-"));
  // Dev-only switches left on by a stray .env file must not reach a production bundle.
  execFileSync(process.execPath, [vite, "build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], {
    cwd: root,
    stdio: "pipe",
    env: buildEnv({ VITE_ENABLE_ANVIL: "1", VITE_FUNDING_FIXTURE: "1" }),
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

  it("refuses framing", () => {
    expect(policy("X-Frame-Options")).toBe("DENY");
    expect(policy("Content-Security-Policy")).toMatch(/(^|; )frame-ancestors 'none'(;|$)/);
  });

  it("sets nosniff, the referrer policy and a permissions policy", () => {
    expect(policy("X-Content-Type-Options")).toBe("nosniff");
    expect(policy("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(policy("Permissions-Policy")).toMatch(/camera=\(\)/);
  });

  it("doesn't isolate the opener (Coinbase Wallet popups need it)", () => {
    expect(policy("Cross-Origin-Opener-Policy")).toBeUndefined();
  });

  it("enforces a full policy that allows each page's inline theme script by hash", () => {
    expect(policy("Content-Security-Policy-Report-Only")).toBeUndefined();
    const csp = policy("Content-Security-Policy") ?? "";
    const directive = (d: string) => csp.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${d} `)) ?? "";
    const pages = files(out).filter((f) => f.endsWith(".html"));
    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) {
      for (const [, body] of readFileSync(page, "utf8").matchAll(/<script>([\s\S]*?)<\/script>/g)) {
        const hash = `'sha256-${createHash("sha256").update(body!).digest("base64")}'`;
        expect(directive("script-src"), page).toContain(hash);
      }
    }
    expect(directive("script-src")).not.toMatch(/unsafe-inline|unsafe-eval|https:|\*/);
    expect(directive("frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive("object-src")).toBe("object-src 'none'");
    expect(directive("base-uri")).toBe("base-uri 'self'");
    // Any https: or wss: host, so an RPC set in settings works (the chains' own RPCs, the worker, the funding venues
    // and the wallets' relays are all https: or wss:); no plain http: or ws: off this origin.
    expect(directive("connect-src")).toBe("connect-src 'self' https: wss:");
    for (const url of [...[robinhoodTestnet, robinhoodMainnet, baseSepolia].flatMap((c) => c.rpcUrls.default.http), "https://skate-worker.mallard.workers.dev"])
      expect(new URL(url).protocol, url).toBe("https:");
  });
});

describe("production bundle (B:L-43, A:H668)", () => {
  const js = () =>
    files(join(out, "assets"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  // Which of `needles` the bundle contains (not the bundle itself: a failure would print megabytes).
  const found = (...needles: string[]) => {
    const code = js().toLowerCase();
    return needles.filter((n) => code.includes(n.toLowerCase()));
  };

  it("drops the anvil dev wallet even with VITE_ENABLE_ANVIL=1", () => {
    // (The SDK's chain list still names anvil's RPC; the app never connects to it.)
    expect(found("Anvil dev account", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC")).toEqual([]);
  });

  it("drops the funding fixture even with VITE_FUNDING_FIXTURE=1", () => {
    expect(found("Dev fixture: sample rates")).toEqual([]);
  });

  it("never points at a local worker", () => {
    expect(found("127.0.0.1:8787", "localhost:8787")).toEqual([]);
    expect(found("https://skate-worker.mallard.workers.dev")).toHaveLength(1);
  });

  it("stamps the commit it was built from", () => {
    const stamps = [...js().matchAll(/["'`]([0-9a-f]{40})(?:-dirty)?["'`]/g)].map((m) => m[1]!);
    // HEAD can move while the build runs (others commit here too): the stamp is HEAD or one of its ancestors.
    const ours = stamps.filter((sha) => {
      try {
        git("merge-base", "--is-ancestor", sha, "HEAD");
        return true;
      } catch {
        return false;
      }
    });
    expect(ours).toHaveLength(1);
  });

  /** A build that should stop before it writes anything; its output. */
  const refused = (env: Record<string, string>) => {
    const r = spawnSync(process.execPath, [vite, "build", "--outDir", join(out, "never"), "--logLevel", "error"], {
      cwd: root,
      encoding: "utf8",
      env: buildEnv(env),
    });
    expect(r.status, JSON.stringify(env)).not.toBe(0);
    return r.stderr + r.stdout;
  };

  it("refuses a production build aimed at a local or plain-http worker or RPC", () => {
    for (const url of ["http://127.0.0.1:8787", "http://skate-worker.example.com", "https://localhost:8787"])
      expect(refused({ VITE_FUNDING_API_URL: url }), url).toContain("VITE_FUNDING_API_URL");
    // A node left in .env.local for anvil work would be every visitor's first RPC.
    for (const url of ["http://127.0.0.1:8545", "http://rpc.example.com"])
      expect(refused({ VITE_ROBINHOOD_RPC_URL: url }), url).toContain("VITE_ROBINHOOD_RPC_URL");
  }, 120_000);

  it("refuses a release build it can't stamp with a clean commit", () => {
    // No git here, so the stamp would be "unknown".
    expect(refused({ SKATE_RELEASE: "1", GIT_DIR: join(out, "no-git") })).toMatch(/clean commit/);
  }, 60_000);
});

describe("dependency licenses in the bundle (B:L-47)", () => {
  it("ships no MetaMask SDK (non-commercial licence): EIP-6963 discovery finds the extension", () => {
    expect(files(join(out, "assets")).filter((f) => /metamask/i.test(f))).toEqual([]);
    const code = files(join(out, "assets"))
      .filter((f) => f.endsWith(".js"))
      .some((f) => readFileSync(f, "utf8").includes("metamask-sdk.api.cx.metamask.io"));
    expect(code).toBe(false);
  });
});
