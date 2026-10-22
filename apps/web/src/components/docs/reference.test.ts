import { describe, expect, it } from "vitest";
import deployment from "../../../../../contracts/deployments/46630.json";
import workerKeeperConfig from "../../../../worker/src/keeper/config.ts?raw";
import workerWrangler from "../../../../worker/wrangler.jsonc?raw";
import advanced from "./AdvancedSections.tsx?raw";
import { MAINNET_FEEDS, MAINNET_USDG_FEED, MAINNET_VAULTS, RATE_TARGETS, testnetExtras } from "./reference";

// B:L-56: the docs' address tables mirror the deployment file and the worker. Nothing here may drift from them.

describe("docs reference data", () => {
  it("keeps no address literals in the docs components", () => {
    expect(advanced.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []).toEqual([]);
  });

  it("reads the testnet's extra addresses from the deployment file", () => {
    expect(testnetExtras(46630)).toEqual({ oracleFactory: deployment.oracleFactory, keeper: deployment.keeper });
    expect(testnetExtras(4663)).toBeUndefined();
  });

  it("shows the mainnet feeds and vaults the worker copies", () => {
    const addresses = [...Object.values(MAINNET_FEEDS).map((f) => f.address), MAINNET_USDG_FEED, ...Object.values(MAINNET_VAULTS).map((v) => v.address)];
    for (const a of addresses) expect(workerKeeperConfig, a).toContain(a);
  });

  it("falls back to the worker's own rate targets", () => {
    const raw = /"RATE_TARGETS":\s*"((?:[^"\\]|\\.)*)"/.exec(workerWrangler)?.[1];
    expect(raw).toBeDefined();
    expect(RATE_TARGETS).toEqual(JSON.parse(JSON.parse(`"${raw}"`)));
  });
});
