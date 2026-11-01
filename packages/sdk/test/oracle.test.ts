import type { Address, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { LOG_RANGE } from "../src/activity";
import {
  answerAt,
  chainlinkOraclePrice,
  readFeedAnswers,
  readOraclePrices,
  type ChainlinkOracleConfig,
  type FeedUpdate,
} from "../src/oracle";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const NVDA_FEED = "0x00000000000000000000000000000000000000aA" as Address;
const USDG_FEED = "0x00000000000000000000000000000000000000bB" as Address;
const ORACLE = "0x00000000000000000000000000000000000000cC" as Address;
const E8 = 10n ** 8n;

// The testnet NVDA oracle: NVDA / USD over USDG / USD, both 8 decimals; NVDA has 18 decimals, USDG 6.
const nvda: ChainlinkOracleConfig = {
  baseFeed1: NVDA_FEED,
  baseFeed2: ZERO,
  quoteFeed1: USDG_FEED,
  quoteFeed2: ZERO,
  scaleFactor: 10n ** 24n,
  hasVaults: false,
};

const up = (blockNumber: bigint, answer: bigint, logIndex = 0): FeedUpdate => ({ blockNumber, logIndex, answer });

describe("answerAt", () => {
  const updates = [up(100n, 1n), up(200n, 2n), up(200n, 3n, 5), up(300n, 4n)];
  it("takes the last update at or before the block", () => {
    expect(answerAt(updates, 150n)).toBe(1n);
    expect(answerAt(updates, 299n)).toBe(3n);
    expect(answerAt(updates, 300n)).toBe(4n);
    expect(answerAt(updates, 10_000n)).toBe(4n);
  });
  it("uses the block's last update (state at the end of the block), in any order", () => {
    expect(answerAt([...updates].reverse(), 200n)).toBe(3n);
  });
  it("is undefined before the first update", () => {
    expect(answerAt(updates, 99n)).toBeUndefined();
  });
});

describe("chainlinkOraclePrice", () => {
  it("scales the base feed and divides by the quote feed", () => {
    // $180 NVDA, USDG at $1: 180 USDG (6 decimals) per NVDA (18 decimals), scaled by 1e36.
    const price = chainlinkOraclePrice(nvda, (f) => (f === NVDA_FEED ? 180n * E8 : E8));
    expect(price).toBe((180n * 10n ** 6n * 10n ** 36n) / 10n ** 18n);
    // USDG off its peg makes NVDA cost more of it, rounded down like mulDiv.
    expect(chainlinkOraclePrice(nvda, (f) => (f === NVDA_FEED ? 180n * E8 : 99_970_000n))).toBe(
      (10n ** 24n * 180n * E8) / 99_970_000n,
    );
  });
  it("prices an exchange-rate feed with no quote feed", () => {
    const syrup = { ...nvda, baseFeed1: NVDA_FEED, quoteFeed1: ZERO, scaleFactor: 10n ** 18n };
    expect(chainlinkOraclePrice(syrup, () => 1_014_482_851_852_623_049n)).toBe(1_014_482_851_852_623_049n * 10n ** 18n);
  });
  it("gives nothing when an answer is missing or the oracle has a vault", () => {
    expect(chainlinkOraclePrice(nvda, (f) => (f === NVDA_FEED ? 180n * E8 : undefined))).toBeUndefined();
    expect(chainlinkOraclePrice({ ...nvda, hasVaults: true }, () => E8)).toBeUndefined();
  });
});

/** A Chainlink proxy's reads: its current aggregator and each phase's (index 0 is phase 1). */
interface Proxy {
  aggregator: Address;
  phases: Address[];
}

/**
 * A client whose getLogs serves AnswerUpdated logs from `logs`, recording each queried range. `proxies` are feeds shaped
 * like Chainlink's proxy: they log nothing themselves and name their aggregators.
 */
function fakeClient(
  logs: Record<string, FeedUpdate[]>,
  archive: Record<string, bigint> = {},
  proxies: Record<string, Proxy> = {},
  /** decimals() by address; 8 for anything not listed. */
  decimals: Record<string, number> = {},
) {
  const queries: { feed: string; from: bigint; to: bigint }[] = [];
  // Each source's rounds count up from 1 in block order, as an aggregator's do.
  const rounds = (a: string) =>
    [...(logs[a] ?? [])]
      .sort((x, y) => (x.blockNumber < y.blockNumber ? -1 : x.blockNumber > y.blockNumber ? 1 : x.logIndex - y.logIndex))
      .map((u, i) => ({ ...u, roundId: BigInt(i + 1) }));
  const immutables: Record<string, Address | bigint> = {
    BASE_VAULT: ZERO,
    QUOTE_VAULT: ZERO,
    BASE_FEED_1: nvda.baseFeed1,
    BASE_FEED_2: nvda.baseFeed2,
    QUOTE_FEED_1: nvda.quoteFeed1,
    QUOTE_FEED_2: nvda.quoteFeed2,
    SCALE_FACTOR: nvda.scaleFactor,
  };
  const client = {
    async getBlockNumber() {
      return 3_000_000n;
    },
    async getLogs({
      address,
      fromBlock,
      toBlock,
      args,
    }: { address: Address | Address[]; fromBlock: bigint; toBlock: bigint; args?: { roundId?: bigint } }) {
      if (toBlock - fromBlock + 1n > LOG_RANGE) throw new Error("range too wide");
      // As Robinhood Chain's public RPC: a list of addresses only over 100,000 blocks at most.
      if (Array.isArray(address) && toBlock - fromBlock + 1n > 100_000n) throw new Error("send one value per position");
      const addresses = Array.isArray(address) ? address : [address];
      for (const feed of addresses) queries.push({ feed, from: fromBlock, to: toBlock });
      return addresses
        .flatMap(rounds)
        .filter((u) => u.blockNumber >= fromBlock && u.blockNumber <= toBlock)
        .filter((u) => args?.roundId === undefined || u.roundId === args.roundId)
        .map((u) => ({ blockNumber: u.blockNumber, logIndex: u.logIndex, args: { current: u.answer, roundId: u.roundId } }));
    },
    async readContract({
      address,
      functionName,
      args,
      blockNumber,
    }: { address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) {
      const proxy = proxies[address];
      if (functionName === "decimals") return decimals[address] ?? 8;
      if (functionName === "aggregator" || functionName === "phaseId" || functionName === "phaseAggregators") {
        // A plain feed (SkateMockFeed) has none of these.
        if (!proxy) throw new Error("execution reverted");
        if (functionName === "aggregator") return proxy.aggregator;
        if (functionName === "phaseId") return proxy.phases.length;
        return proxy.phases[Number(args![0]) - 1] ?? ZERO;
      }
      if (functionName === "price") {
        const p = archive[String(blockNumber)];
        if (p === undefined) throw new Error("historical state is not available");
        return p;
      }
      return immutables[functionName];
    },
  };
  return { client: client as unknown as PublicClient, queries };
}

describe("readFeedAnswers", () => {
  // A feed updating every 2,600 blocks (~5 minutes), silent for 1.5M blocks (a weekend) before block 2,000,000.
  const updates = [
    ...Array.from({ length: 40 }, (_, i) => up(400_000n + BigInt(i) * 2600n, 100n + BigInt(i))),
    ...Array.from({ length: 40 }, (_, i) => up(2_000_000n + BigInt(i) * 2600n, 200n + BigInt(i))),
  ];

  it("prices nearby blocks from one query", async () => {
    const { client, queries } = fakeClient({ [NVDA_FEED]: updates });
    const got = await readFeedAnswers(client, NVDA_FEED, [2_010_000n, 2_003_000n], 0n);
    expect(got.get(2_010_000n)).toBe(203n); // last update at 2,007,800
    expect(got.get(2_003_000n)).toBe(201n); // last update at 2,002,600
    expect(queries).toHaveLength(1);
  });

  it("widens the window across a weekend with no updates", async () => {
    const { client, queries } = fakeClient({ [NVDA_FEED]: updates });
    const got = await readFeedAnswers(client, NVDA_FEED, [1_999_999n], 0n);
    expect(got.get(1_999_999n)).toBe(139n); // Friday's last update, 1.5M blocks earlier
    expect(queries.length).toBeGreaterThan(1);
    expect(queries.length).toBeLessThanOrEqual(5);
  });

  it("queries far-apart blocks separately instead of everything between", async () => {
    const { client, queries } = fakeClient({ [NVDA_FEED]: updates });
    const got = await readFeedAnswers(client, NVDA_FEED, [2_050_000n, 450_000n], 0n);
    expect(got.get(2_050_000n)).toBe(219n);
    expect(got.get(450_000n)).toBe(119n);
    const scanned = queries.reduce((s, q) => s + (q.to - q.from + 1n), 0n);
    expect(scanned).toBeLessThan(100_000n);
  });

  it("leaves out a block with no update since fromBlock", async () => {
    const { client } = fakeClient({ [NVDA_FEED]: updates });
    const got = await readFeedAnswers(client, NVDA_FEED, [390_000n], 100_000n);
    expect(got.size).toBe(0);
  });

  // On mainnet a feed is a Chainlink proxy, which emits nothing: AnswerUpdated comes from the aggregator behind it,
  // and from an earlier phase's aggregator before the proxy switched.
  it("reads a Chainlink proxy's answers from its aggregators, every phase", async () => {
    const AGG = "0x00000000000000000000000000000000000000dd" as Address;
    const OLD_AGG = "0x00000000000000000000000000000000000000ee" as Address;
    const { client, queries } = fakeClient(
      { [OLD_AGG]: updates.slice(0, 40), [AGG]: updates.slice(40) },
      {},
      { [NVDA_FEED]: { aggregator: AGG, phases: [ZERO, OLD_AGG, AGG] } },
    );
    // 1,999,999 is after a weekend with no updates: the window widens past what the RPC allows a list of addresses.
    const got = await readFeedAnswers(client, NVDA_FEED, [2_010_000n, 1_999_999n, 450_000n], 0n);
    expect(got.get(2_010_000n)).toBe(203n);
    expect(got.get(1_999_999n)).toBe(139n);
    expect(got.get(450_000n)).toBe(119n);
    expect(new Set(queries.map((q) => q.feed))).toEqual(new Set([AGG, OLD_AGG]));
  });

  // D-13 (2026-10-29 final audit): every phase's logs were merged as if each answered in the proxy's decimals and
  // was the one the proxy read at every block.
  const AGG = "0x00000000000000000000000000000000000000dd" as Address;
  const OLD_AGG = "0x00000000000000000000000000000000000000ee" as Address;
  const proxy = { [NVDA_FEED]: { aggregator: AGG, phases: [OLD_AGG, AGG] } };

  it("leaves out a phase whose decimals aren't the proxy's", async () => {
    const { client } = fakeClient({ [OLD_AGG]: updates.slice(0, 40), [AGG]: updates.slice(40) }, {}, proxy, { [OLD_AGG]: 18 });
    const got = await readFeedAnswers(client, NVDA_FEED, [2_010_000n, 450_000n], 0n);
    expect(got.get(2_010_000n)).toBe(203n);
    // 119 from an 18-decimal aggregator would read as 1e10 times too small against an 8-decimal SCALE_FACTOR.
    expect(got.has(450_000n)).toBe(false);
  });

  it("stops counting an earlier phase at the next phase's first round, though it keeps publishing", async () => {
    // The old aggregator goes on answering 900, 901, ... halfway between the new one's rounds.
    const stale = Array.from({ length: 40 }, (_, i) => up(2_001_300n + BigInt(i) * 2600n, 900n + BigInt(i)));
    const { client } = fakeClient({ [OLD_AGG]: [...updates.slice(0, 40), ...stale], [AGG]: updates.slice(40) }, {}, proxy);
    const got = await readFeedAnswers(client, NVDA_FEED, [2_010_000n, 1_999_999n, 450_000n], 0n);
    expect(got.get(2_010_000n)).toBe(203n); // not the old aggregator's 903 at 2,009,100
    expect(got.get(1_999_999n)).toBe(139n); // before the switch the old one is the proxy's
    expect(got.get(450_000n)).toBe(119n);
  });

  it("drops an earlier phase entirely when the next one started before the range", async () => {
    const { client } = fakeClient({ [OLD_AGG]: updates, [AGG]: [up(100n, 1n), ...updates.slice(40)] }, {}, proxy);
    const got = await readFeedAnswers(client, NVDA_FEED, [2_010_000n, 450_000n], 200_000n);
    expect(got.get(2_010_000n)).toBe(203n);
    // The old aggregator's 119 at 449,800 came after the new one's first round (block 100): the proxy read the new one,
    // which has nothing between 200,000 and 450,000.
    expect(got.has(450_000n)).toBe(false);
  });
});

describe("readOraclePrices", () => {
  it("rebuilds the oracle price from both feeds' logs", async () => {
    const { client } = fakeClient({
      [NVDA_FEED]: [up(1000n, 180n * E8), up(5000n, 185n * E8)],
      [USDG_FEED]: [up(900n, E8), up(4000n, 99_980_000n)],
    });
    const got = await readOraclePrices(client, ORACLE, [3000n, 6000n], { fromBlock: 0n });
    expect(got.get(3000n)).toBe((10n ** 24n * 180n * E8) / E8);
    expect(got.get(6000n)).toBe((10n ** 24n * 185n * E8) / 99_980_000n);
  });

  it("falls back to archive state for a block the logs can't price, and leaves out what neither can", async () => {
    const { client } = fakeClient({ [NVDA_FEED]: [up(1000n, 180n * E8)], [USDG_FEED]: [up(1000n, E8)] }, { "500": 123n });
    const got = await readOraclePrices(client, ORACLE, [500n, 400n, 2000n], { fromBlock: 0n });
    expect(got.get(500n)).toBe(123n);
    expect(got.has(400n)).toBe(false);
    expect(got.get(2000n)).toBe(10n ** 24n * 180n);
  });
});
