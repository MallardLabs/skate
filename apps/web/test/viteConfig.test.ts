// The dev server (A:H673): it inlines the throwaway dev-wallet key, so it must stay on this machine.
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import config, { checkPublicUrl, checkReleaseStamp, gitCommit, isLoopbackHost, unstamped } from "../vite.config";

const KEY = `0x${"11".repeat(32)}`;
const serve = () => config({ command: "serve", mode: "development", isSsrBuild: false, isPreview: false });
const guard = (c: ReturnType<typeof serve>) =>
  (c.plugins as Plugin[]).flat().find((p) => p && p.name === "skate9-dev-key-guard") as Plugin & {
    configResolved: (c: Pick<ResolvedConfig, "server">) => void;
  };

afterEach(() => {
  delete process.env.SKATE_DEV_WALLET_PK;
});

describe("vite serve (A:H673)", () => {
  it("listens on localhost", () => {
    expect(serve().server?.host).toBe("localhost");
  });

  it("knows which hosts stay on this machine", () => {
    for (const h of [undefined, false, "localhost", "127.0.0.1", "127.0.0.2", "::1", "[::1]"]) expect(isLoopbackHost(h), String(h)).toBe(true);
    for (const h of [true, "0.0.0.0", "::", "192.168.1.20", "skate.local"]) expect(isLoopbackHost(h), String(h)).toBe(false);
  });

  it("refuses to serve the dev key beyond localhost", () => {
    process.env.SKATE_DEV_WALLET_PK = KEY;
    const g = guard(serve());
    expect(() => g.configResolved({ server: { host: "0.0.0.0" } } as never)).toThrow(/SKATE_DEV_WALLET_PK/);
    expect(() => g.configResolved({ server: { host: true } } as never)).toThrow(/SKATE_DEV_WALLET_PK/);
    expect(() => g.configResolved({ server: { host: "localhost" } } as never)).not.toThrow();
  });

  it("lets any host through without a dev key", () => {
    const g = guard(serve());
    expect(() => g.configResolved({ server: { host: "0.0.0.0" } } as never)).not.toThrow();
  });
});

// Production builds (B:L-43): no local endpoints from a stray .env file, and a release ships only a committed tree.
describe("vite build (B:L-43)", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  it("refuses local or plain-http endpoints", () => {
    for (const name of ["VITE_FUNDING_API_URL", "VITE_ROBINHOOD_RPC_URL"]) {
      for (const url of ["http://127.0.0.1:8545", "http://rpc.example", "https://localhost:8545", "https://0.0.0.0", "https://node.localhost", "nope"])
        expect(() => checkPublicUrl(name, url), url).toThrow(name);
      expect(() => checkPublicUrl(name, "https://rpc.example")).not.toThrow();
      expect(() => checkPublicUrl(name, undefined)).not.toThrow();
    }
  });

  it("stamps -dirty when the root manifest or lockfile changed (they hold the bundle's overrides)", () => {
    for (const file of ["../../package.json", "../../pnpm-lock.yaml"]) {
      const git = (...args: string[]) => (args[0] === "rev-parse" ? SHA : args.includes(file) ? ` M ${file.slice(6)}` : "");
      expect(gitCommit(git), file).toBe(`${SHA}-dirty`);
    }
    expect(gitCommit((...args) => (args[0] === "rev-parse" ? SHA : ""))).toBe(SHA);
    expect(
      gitCommit(() => {
        throw new Error("not a git repository");
      }),
    ).toBe("unknown");
  });

  it("stamps -dirty when a file the bundle takes from outside the app changed (2026-10-24 #20)", () => {
    // `git status -- <pathspec>...`: a pathspec covers a file at or under it ("." is the app itself).
    const covers = (spec: string, file: string) => (spec === "." ? !file.startsWith("../") : file === spec || file.startsWith(`${spec}/`));
    for (const file of ["../../docs/legal/terms.md", "../../docs/legal/privacy.md", "../../contracts/deployments/46630.json"]) {
      const git = (...args: string[]) =>
        args[0] === "rev-parse" ? SHA : args.slice(args.indexOf("--") + 1).some((s) => covers(s, file)) ? ` M ${file.slice(6)}` : "";
      expect(gitCommit(git), file).toBe(`${SHA}-dirty`);
    }
  });

  it("fails a build that bundles a file the stamp doesn't cover (2026-10-24 #20)", () => {
    const app = join(__dirname, "..");
    const at = (p: string) => join(app, p).split(sep).join("/");
    const covered = [
      at("src/main.tsx"),
      `${at("../../docs/legal/terms.md")}?raw`,
      at("../../contracts/deployments/46630.json"),
      at("../../packages/sdk/src/index.ts"),
      at("../worker/src/client.ts"),
      at("node_modules/react/index.js"),
      `${String.fromCharCode(0)}vite/modulepreload-polyfill.js`,
    ];
    expect(unstamped(covered, app)).toEqual([]);
    const strays = [`${at("../../docs/fees.md")}?raw`, at("../../contracts/deployments/84532.json"), at("../worker/wrangler.jsonc")];
    expect(unstamped([...covered, ...strays], app)).toEqual(["../../contracts/deployments/84532.json", "../../docs/fees.md", "../worker/wrangler.jsonc"]);
  });

  it("builds a release only from a clean commit", () => {
    for (const stamp of [`${SHA}-dirty`, "unknown", ""]) expect(() => checkReleaseStamp(stamp), stamp).toThrow(/clean commit/);
    expect(() => checkReleaseStamp(SHA)).not.toThrow();
  });

  it("deploys as a release", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.deploy).toMatch(/SKATE_RELEASE:\s*'1'/);
    expect(pkg.scripts.deploy).toMatch(/pnpm build && wrangler deploy/);
  });
});
