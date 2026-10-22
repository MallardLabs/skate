// Licences of what the web bundle pulls in (B:L-47): the app's source is private, so no AGPL code may ship in it.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** A package's package.json as `from` (a package dir) resolves it: pnpm puts a package's deps beside it. */
function depManifest(from: string, name: string): { version: string; license: string } {
  const own = realpathSync(from);
  const nodeModules = join(own, "..", ...name.split("/").map(() => ".."));
  for (const dir of [join(own, "node_modules", name), join(nodeModules, name)]) {
    if (existsSync(join(dir, "package.json"))) return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  }
  throw new Error(`${name} not found from ${own}`);
}

describe("ua-parser-js (RainbowKit's browser detection)", () => {
  it("resolves to the MIT 1.x line, not the AGPL 2.x line", () => {
    const pkg = depManifest(join(__dirname, "../node_modules/@rainbow-me/rainbowkit"), "ua-parser-js");
    expect(pkg.license).toBe("MIT");
    expect(pkg.version).toMatch(/^1\./);
  });
});
