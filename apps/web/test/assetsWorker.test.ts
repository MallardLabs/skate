// worker/index.js: what the web app's Worker answers when no static file matched and the request isn't a navigation.
import { describe, expect, it } from "vitest";
import worker from "../worker/index.js";

const shell = new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
const env = { ASSETS: { fetch: async () => shell.clone() } };
const get = (path: string) => worker.fetch(new Request(`https://skate.example${path}`), env);

describe("asset 404s (B:I-23)", () => {
  it("answers 404 for a hashed chunk that isn't there (an old tab after a deploy)", async () => {
    const res = await get("/assets/portfolio-00000000.js");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).not.toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("still gives everything else the app shell", async () => {
    for (const path of ["/multiply/NVDA", "/portfolio", "/assetsfoo"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toBe("<!doctype html>");
    }
  });
});
