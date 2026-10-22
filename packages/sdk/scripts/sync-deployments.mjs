// Copies contracts/deployments/<chainId>.json into a typed TS module the SDK can import.
// Run after every broadcast that rewrites a deployment file: DeploySkate, MigrateToUniswap, AddMarkets or
// DeployAccounts. Git-ignored deployment files (a local anvil chain) are left out, so the committed module reproduces
// from a clean clone; `--local` adds them for local work (don't commit that). test/deployments-drift.test.ts checks it.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDeployBlock, deploymentFiles, renderGenerated, toRawDeployment } from "./deployments-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, "../../../contracts/deployments");
const out = join(here, "../src/deployments.generated.ts");
const local = process.argv.includes("--local");

const entries = [];
for (const f of deploymentFiles(srcDir, { local })) {
  if (!f.json.universalRouter) {
    // Pre-Uniswap deployment (oracle swapper): run contracts/script/MigrateToUniswap.s.sol on that chain first.
    console.warn(`Skipping ${f.file}: no Uniswap pools yet. Run script/MigrateToUniswap.s.sol on chain ${f.chainId}.`);
    continue;
  }
  checkDeployBlock(srcDir, f);
  entries.push(toRawDeployment(f.file, f.json));
}

writeFileSync(out, renderGenerated(entries));
console.log(`Synced ${entries.length} deployment(s): ${entries.map((e) => e.chainId).join(", ")}${local ? " (with local chains: don't commit)" : ""}`);
