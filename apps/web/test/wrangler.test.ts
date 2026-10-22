// The static app's Cloudflare config (apps/web/wrangler.jsonc).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** wrangler.jsonc without its whole-line // comments. */
const config = () =>
  JSON.parse(
    readFileSync(join(__dirname, "../wrangler.jsonc"), "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n"),
  ) as Record<string, unknown> & { assets: Record<string, unknown> };

describe("wrangler.jsonc", () => {
  it("serves no preview URLs, so old versions can't be reached (A:H681, B:NV-9)", () => {
    expect(config().preview_urls).toBe(false);
    expect(config().workers_dev).toBe(true);
  });

});
