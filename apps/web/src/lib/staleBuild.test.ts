import { describe, expect, it, vi } from "vitest";
import { isStaleChunkError, reloadOnce } from "./staleBuild";

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe("reloadOnce (B:I-23)", () => {
  it("reloads the first time a chunk fails", () => {
    const reload = vi.fn();
    expect(reloadOnce(memory(), reload, 1_000_000)).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("doesn't loop: a second failure right after the reload shows the error instead", () => {
    const store = memory();
    const reload = vi.fn();
    reloadOnce(store, reload, 1_000_000);
    expect(reloadOnce(store, reload, 1_005_000)).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("reloads again for a later deploy in the same tab", () => {
    const store = memory();
    const reload = vi.fn();
    reloadOnce(store, reload, 1_000_000);
    expect(reloadOnce(store, reload, 1_000_000 + 5 * 60_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("reloads without storage (private windows, blocked storage)", () => {
    const reload = vi.fn();
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(reloadOnce(broken, reload, 1_000_000)).toBe(true);
    expect(reloadOnce(null, reload, 1_000_000)).toBe(true);
  });
});

describe("isStaleChunkError", () => {
  it("knows each browser's failed dynamic import", () => {
    for (const m of [
      "Failed to fetch dynamically imported module: https://x/assets/a.js",
      "error loading dynamically imported module: https://x/assets/a.js",
      "Importing a module script failed.",
      "Unable to preload CSS for /assets/a.css",
      "'text/html' is not a valid JavaScript MIME type.",
    ])
      expect(isStaleChunkError(new Error(m)), m).toBe(true);
    expect(isStaleChunkError(Object.assign(new Error("x"), { name: "ChunkLoadError" }))).toBe(true);
  });

  it("leaves other errors alone", () => {
    expect(isStaleChunkError(new Error("Cannot read properties of undefined"))).toBe(false);
    expect(isStaleChunkError("nope")).toBe(false);
    expect(isStaleChunkError(undefined)).toBe(false);
  });
});
