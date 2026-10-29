/**
 * sync-deployments' reader (scripts/deployments-lib.mjs) takes a deployment file only under the chain its name says.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deploymentFiles } from "../scripts/deployments-lib.mjs";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function filesWith(name: string, chainId: number) {
  dir = mkdtempSync(join(tmpdir(), "skate-deployments-"));
  writeFileSync(join(dir, name), JSON.stringify({ chainId, deployedAtBlock: 1, markets: {} }));
  return () => deploymentFiles(dir!, { local: true });
}

describe("deployment files (audit 2026-10-24 #10)", () => {
  it("refuses a file whose chainId isn't the chain its name says", () => {
    expect(filesWith("46630.json", 4663)).toThrow("46630.json: its chainId is 4663, not the chain its name says");
  });

  it("reads a file named for its chain", () => {
    expect(filesWith("46630.json", 46630)().map((f) => f.chainId)).toEqual([46630]);
  });
});
