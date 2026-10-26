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

  it("keeps the SPA fallback for pages and sends the rest to the 404 script (B:I-23)", () => {
    const c = config();
    expect(c.assets.not_found_handling).toBe("single-page-application");
    expect(c.assets.binding).toBe("ASSETS");
    expect(c.main).toBe("./worker/index.js");
    // Without run_worker_first the script runs only for requests that match no file and aren't page navigations.
    expect(c.assets.run_worker_first).toBeUndefined();
  });
});
