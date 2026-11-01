import { describe, expect, it } from "vitest";
import { LOG_REORG_MARGIN } from "../src/activity";
import { baseSepolia, chainProfile, robinhoodMainnet, robinhoodTestnet } from "../src/chains";

/** Minutes of blocks in `blocks` on a chain with `blocksPerHour`. */
const minutes = (blocks: bigint, blocksPerHour: bigint) => (Number(blocks) * 60) / Number(blocksPerHour);

describe("chain profiles", () => {
  // D-28 (2026-10-29 final audit): the reorg margin is meant as about five minutes of blocks; on Robinhood Chain 2,000
  // blocks at ~0.11 s were 3.7 minutes. Base's 150 blocks at 2 s are five.
  it.each([
    ["Robinhood testnet", robinhoodTestnet.id],
    ["Robinhood mainnet", robinhoodMainnet.id],
    ["Base Sepolia", baseSepolia.id],
    ["Base", 8453],
  ])("re-reads about five minutes under the head on %s", (_, id) => {
    const p = chainProfile(id);
    expect(minutes(p.logReorgMargin, p.blocksPerHour)).toBeGreaterThanOrEqual(4.95);
    expect(minutes(p.logReorgMargin, p.blocksPerHour)).toBeLessThan(5.1);
  });

  it("gives the activity scan Robinhood Chain's margin", () => {
    expect(LOG_REORG_MARGIN).toBe(chainProfile(robinhoodTestnet.id).logReorgMargin);
  });
});
