import { describe, expect, it } from "vitest";
import deployment from "../../../../../contracts/deployments/46630.json";
import workerKeeperConfig from "../../../../worker/src/keeper/config.ts?raw";
import workerWrangler from "../../../../worker/wrangler.jsonc?raw";
import advanced from "./AdvancedSections.tsx?raw";
import { MAINNET_FEEDS, MAINNET_USDG_FEED, MAINNET_VAULTS, RATE_TARGETS, testnetExtras } from "./reference";

// B:L-56: the docs' address tables mirror the deployment file and the worker. Nothing here may drift from them.

/** The worker's `export const <name> ... = { key: '0x…', … }` entries, by key. */
function workerAddresses(name: string): Record<string, string> {
  const body = new RegExp(`export const ${name}\\b[^=]*=\\s*\\{([\\s\\S]*?)\\n\\};`).exec(workerKeeperConfig)?.[1];
  if (!body) throw new Error(`${name} not found in the worker's keeper config`);
  return Object.fromEntries([...body.matchAll(/(\w+):\s*'(0x[0-9a-fA-F]{40})'/g)].map((m) => [m[1]!, m[2]!]));
}

/** The worker's feed keys, as the docs name the markets. */
const DOCS_KEY: Record<string, string> = { CBBTC: "cbBTC", SYRUPUSDG: "syrupUSDG" };

describe("docs reference data", () => {
  it("keeps no address literals in the docs components", () => {
    expect(advanced.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []).toEqual([]);
  });

  it("reads the testnet's extra addresses from the deployment file", () => {
    expect(testnetExtras(46630)).toEqual({ oracleFactory: deployment.oracleFactory, keeper: deployment.keeper });
    expect(testnetExtras(4663)).toBeUndefined();
  });

  it("shows each market the mainnet feed the worker copies onto it, and every one it copies", () => {
    const { USDG, ...feeds } = workerAddresses("MAINNET_FEEDS");
    const worker = Object.fromEntries(Object.entries(feeds).map(([k, a]) => [DOCS_KEY[k] ?? k, a]));
    expect(Object.keys(worker).length).toBeGreaterThan(0);
    expect(Object.fromEntries(Object.entries(MAINNET_FEEDS).map(([k, f]) => [k, f.address]))).toEqual(worker);
    expect(MAINNET_USDG_FEED).toBe(USDG);
  });

  it("shows the mainnet vaults the worker copies, by market", () => {
    const worker = workerAddresses("MAINNET_VAULTS");
    expect(Object.keys(worker).length).toBeGreaterThan(0);
    expect(Object.fromEntries(Object.entries(MAINNET_VAULTS).map(([k, v]) => [k, v.address]))).toEqual(worker);
  });

  it("falls back to the worker's own rate targets", () => {
    const raw = /"RATE_TARGETS":\s*"((?:[^"\\]|\\.)*)"/.exec(workerWrangler)?.[1];
    expect(raw).toBeDefined();
    expect(RATE_TARGETS).toEqual(JSON.parse(JSON.parse(`"${raw}"`)));
  });
});
