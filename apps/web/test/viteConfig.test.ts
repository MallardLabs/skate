// The dev server (A:H673): it inlines the throwaway dev-wallet key, so it must stay on this machine.
import type { Plugin, ResolvedConfig } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import config, { isLoopbackHost } from "../vite.config";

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
