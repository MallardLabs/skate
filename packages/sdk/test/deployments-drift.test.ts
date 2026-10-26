/**
 * The deployment addresses live in a few hand-synced places. This checks, read-only, that the committed copies agree
 * with contracts/deployments: the SDK's generated module (scripts/sync-deployments.mjs) and the worker's vars.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deploymentFiles, toRawDeployment } from "../scripts/deployments-lib.mjs";
import { rawDeployments } from "../src/deployments.generated";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const SYNC = "run `pnpm --filter @skate/sdk sync-deployments` (without --local) and commit the result";

/** wrangler.jsonc without its comments (a // inside a string, as in a URL, stays). */
function readJsonc(path: string): Record<string, unknown> {
  const text = readFileSync(path, "utf8");
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const end = text.indexOf('"', i + 1);
      let j = end;
      while (text[j - 1] === "\\") j = text.indexOf('"', j + 1);
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

describe("deployment drift", () => {
  const tracked = deploymentFiles(join(root, "contracts/deployments"), { local: false }).filter((f) => f.json.universalRouter);

  it("generates only from deployment files a clean clone has", () => {
    const chains = tracked.map((f) => f.chainId).sort();
    const generated = rawDeployments.map((r) => r.chainId).sort();
    expect(generated, `deployments.generated.ts has chains no committed deployment file gives: ${SYNC}`).toEqual(chains);
  });

  it("matches each committed deployment file", () => {
    for (const f of tracked) {
      const entry = rawDeployments.find((r) => r.chainId === f.chainId);
      expect(entry, `${f.file} is missing from deployments.generated.ts: ${SYNC}`).toBeDefined();
      expect(entry, `deployments.generated.ts is out of date with ${f.file}: ${SYNC}`).toEqual(toRawDeployment(f.file, f.json));
    }
  });

  it("matches the worker's testnet feeds and market maker", () => {
    const vars = (readJsonc(join(root, "apps/worker/wrangler.jsonc")).vars ?? {}) as Record<string, string>;
    const testnet = tracked.find((f) => f.chainId === 46630)!;
    const d = toRawDeployment(testnet.file, testnet.json);
    const where = "apps/worker/wrangler.jsonc vars vs contracts/deployments/46630.json";
    const expected: Record<string, string> = { FEED_USDG: d.usdgFeed, MARKET_MAKER: d.marketMaker ?? "" };
    for (const m of d.markets) {
      if (!m.vault) expected[`FEED_${m.symbol.toUpperCase()}`] = m.feed;
    }
    const feedVars = Object.keys(vars).filter((k) => k.startsWith("FEED_"));
    expect(feedVars.sort(), `${where}: a FEED_ var for each market with a feed, and no others`).toEqual(
      Object.keys(expected).filter((k) => k.startsWith("FEED_")).sort(),
    );
    for (const [k, v] of Object.entries(expected)) {
      expect(vars[k]?.toLowerCase(), `${where}: ${k}`).toBe(v.toLowerCase());
    }
  });
});
