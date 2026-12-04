import { getAbiItem, parseAbi, type Address, type PublicClient } from "viem";
import { chainlinkOracleAbi, feedAbi, oracleAbi } from "./abis";
import { chainProfile } from "./chains";
import { limitLogs } from "./logs";

/**
 * Historical Morpho oracle prices without archive state (Robinhood Chain's public RPC keeps only ~10 minutes of it).
 * MorphoChainlinkOracleV2's price() is a pure function of its feeds' latest answers:
 *
 *   price = SCALE_FACTOR × base1 × base2 / (quote1 × quote2)     (an unset feed counts as 1)
 *
 * The scale and feeds are immutables, readable at the latest block, and every feed update emits AnswerUpdated. So the
 * price at the end of block B is the formula over each feed's last AnswerUpdated at or before B. An oracle with an
 * ERC-4626 vault also needs the vault's rate at B, which no log carries; those blocks fall back to an archive read.
 * On mainnet the feeds are Chainlink proxies, which log nothing: the aggregators behind them emit AnswerUpdated.
 */

export interface ChainlinkOracleConfig {
  baseFeed1: Address;
  baseFeed2: Address;
  quoteFeed1: Address;
  quoteFeed2: Address;
  scaleFactor: bigint;
  /** A base or quote vault is set, so the price can't be rebuilt from feed logs. */
  hasVaults: boolean;
}

export interface FeedUpdate {
  blockNumber: bigint;
  logIndex: number;
  answer: bigint;
}

const isZero = (a: Address) => BigInt(a) === 0n;

/** Reads a MorphoChainlinkOracleV2's feeds and scale (immutables, so the latest block is fine). */
export async function readChainlinkOracle(client: PublicClient, oracle: Address): Promise<ChainlinkOracleConfig> {
  const read = <F extends (typeof chainlinkOracleAbi)[number]["name"]>(functionName: F) =>
    client.readContract({ address: oracle, abi: chainlinkOracleAbi, functionName });
  const [baseVault, quoteVault, baseFeed1, baseFeed2, quoteFeed1, quoteFeed2, scaleFactor] = await Promise.all([
    read("BASE_VAULT"),
    read("QUOTE_VAULT"),
    read("BASE_FEED_1"),
    read("BASE_FEED_2"),
    read("QUOTE_FEED_1"),
    read("QUOTE_FEED_2"),
    read("SCALE_FACTOR"),
  ]);
  return {
    baseFeed1: baseFeed1 as Address,
    baseFeed2: baseFeed2 as Address,
    quoteFeed1: quoteFeed1 as Address,
    quoteFeed2: quoteFeed2 as Address,
    scaleFactor: scaleFactor as bigint,
    hasVaults: !isZero(baseVault as Address) || !isZero(quoteVault as Address),
  };
}

/** Pure: the oracle's price given each feed's answer, rounded down like mulDiv. Undefined if an answer is missing. */
export function chainlinkOraclePrice(c: ChainlinkOracleConfig, answer: (feed: Address) => bigint | undefined): bigint | undefined {
  if (c.hasVaults) return undefined;
  const [b1, b2, q1, q2] = [c.baseFeed1, c.baseFeed2, c.quoteFeed1, c.quoteFeed2].map((f) => (isZero(f) ? 1n : answer(f)));
  if (b1 === undefined || b2 === undefined || q1 === undefined || q2 === undefined) return undefined;
  // price() reverts on a negative answer or a zero quote.
  if (b1 < 0n || b2 < 0n || q1 <= 0n || q2 <= 0n) return undefined;
  return (c.scaleFactor * b1 * b2) / (q1 * q2);
}

/** Pure: the answer in force at the end of `block`, i.e. the last update at or before it. */
export function answerAt(updates: readonly FeedUpdate[], block: bigint): bigint | undefined {
  let last: FeedUpdate | undefined;
  for (const u of updates) {
    if (u.blockNumber > block) continue;
    if (!last || u.blockNumber > last.blockNumber || (u.blockNumber === last.blockNumber && u.logIndex > last.logIndex)) last = u;
  }
  return last?.answer;
}

/** Chainlink's aggregator proxy: the aggregator it reads now, and the one behind each phase since it was deployed. */
const proxyAbi = parseAbi([
  "function aggregator() view returns (address)",
  "function phaseId() view returns (uint16)",
  "function phaseAggregators(uint16 phaseId) view returns (address)",
  "function decimals() view returns (uint8)",
]);

/** More phases than any real proxy has: a bound on the reads, in case something else answers phaseId. */
const MAX_PHASES = 32;

/** One contract whose AnswerUpdated logs are a feed's answers. */
export interface FeedLogSource {
  address: Address;
  /**
   * First block its logs no longer count from: where the proxy's next phase began. Undefined for the newest phase (or
   * a feed that is its own source).
   */
  until?: bigint;
}

/**
 * Where a feed's AnswerUpdated logs come from, for blocks from `fromBlock` on. A Chainlink proxy emits none itself, so
 * it's its aggregators: the current one and every earlier phase's, so blocks before a phase change are found too.
 * Anything that isn't a proxy (SkateMockFeed on testnet) is its own source.
 *
 * A proxy's answer at a block is the one aggregator it read then, in the proxy's decimals (what the oracle's
 * SCALE_FACTOR was built on). So an aggregator whose decimals differ is dropped, and an earlier phase counts only
 * until the next one's first round: the proxy is switched to an aggregator once it publishes, and an old one that
 * keeps publishing after that must not stand in for it. No archive state tells when the switch happened, so the next
 * phase's first round stands for it; one before `fromBlock` leaves nothing of the earlier phase.
 */
export async function feedLogSources(client: PublicClient, feed: Address, fromBlock = 0n): Promise<FeedLogSource[]> {
  const read = (address: Address, functionName: "aggregator" | "phaseId" | "phaseAggregators" | "decimals", args?: readonly [number]) =>
    client.readContract({ address, abi: proxyAbi, functionName, args } as never).catch(() => undefined) as Promise<unknown>;
  const isAddress = (a: unknown): a is Address => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && !isZero(a as Address);
  const current = await read(feed, "aggregator");
  if (!isAddress(current)) return [{ address: feed }];
  const phase = Number(await read(feed, "phaseId"));
  // The newest phases, oldest first; the current aggregator is the newest phase's.
  const first = Math.max(1, phase - MAX_PHASES + 1);
  const phases = Number.isInteger(phase) && phase > 0
    ? await Promise.all(Array.from({ length: phase - first + 1 }, (_, i) => read(feed, "phaseAggregators", [first + i])))
    : [];
  const seen = new Map<string, Address>();
  for (const a of [...phases, current]) {
    if (!isAddress(a)) continue;
    seen.delete(a.toLowerCase()); // an aggregator listed twice keeps its latest place
    seen.set(a.toLowerCase(), a);
  }
  const ordered = [...seen.values()];

  // Unread decimals can't be checked, so they don't count: the proxy's failing leaves no source.
  const want = await read(feed, "decimals");
  const decimals = await Promise.all(ordered.map((a) => read(a, "decimals")));
  const starts = await Promise.all(ordered.slice(1).map((a) => firstRoundBlock(client, a, fromBlock)));
  const out: FeedLogSource[] = [];
  ordered.forEach((address, i) => {
    if (want === undefined || decimals[i] === undefined || Number(decimals[i]) !== Number(want)) return;
    out.push(i < ordered.length - 1 ? { address, until: starts[i]! } : { address });
  });
  return out;
}

/**
 * The block of an aggregator's first round (AnswerUpdated with roundId 1), scanning back from the head to `fromBlock`;
 * `fromBlock` when it's older than that.
 */
async function firstRoundBlock(client: PublicClient, aggregator: Address, fromBlock: bigint): Promise<bigint> {
  const event = getAbiItem({ abi: feedAbi, name: "AnswerUpdated" });
  const { logRange } = chainProfile(client.chain?.id);
  for (let to = await client.getBlockNumber(); to >= fromBlock; to -= logRange) {
    const from = to - logRange + 1n > fromBlock ? to - logRange + 1n : fromBlock;
    const logs = await limitLogs(client, () => client.getLogs({ address: aggregator, event, args: { roundId: 1n }, fromBlock: from, toBlock: to }));
    if (logs.length) return logs.reduce((m, l) => (l.blockNumber < m ? l.blockNumber : m), logs[0]!.blockNumber);
  }
  return fromBlock;
}


/**
 * A feed's answer at the end of each block, from its AnswerUpdated logs. Scans back from the newest block in windows
 * that grow 8× while a block's answer is still further back (a stock feed is silent over the weekend), so blocks close
 * together share one query. Stops at `fromBlock`; a block with no update since then is left out. A Chainlink proxy is
 * read through its aggregators (see feedLogSources).
 */
export async function readFeedAnswers(
  client: PublicClient,
  feed: Address,
  blocks: readonly bigint[],
  fromBlock: bigint,
): Promise<Map<bigint, bigint>> {
  const event = getAbiItem({ abi: feedAbi, name: "AnswerUpdated" });
  const sources = await feedLogSources(client, feed, fromBlock);
  const out = new Map<bigint, bigint>();
  let pending = [...new Set(blocks)].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)); // newest first
  // First look-back window: about an hour of blocks, so a feed updating every few minutes shows up.
  const { blocksPerHour: window, logRange } = chainProfile(client.chain?.id);
  let to = pending[0];
  let span = window;
  while (to !== undefined && to >= fromBlock) {
    const from = to - span + 1n > fromBlock ? to - span + 1n : fromBlock;
    // One source per query: the public RPC allows a list of addresses over 100,000 blocks at most. A source's logs
    // count only before its `until`.
    const live = sources.filter((s) => s.until === undefined || s.until > from);
    const logs = (
      await Promise.all(
        live.map(async (s) => {
          const got = await limitLogs(client, () => client.getLogs({ address: s.address, event, fromBlock: from, toBlock: to }));
          return s.until === undefined ? got : got.filter((l) => l.blockNumber < s.until!);
        }),
      )
    ).flat();
    const updates = logs.map((l) => ({ blockNumber: l.blockNumber, logIndex: l.logIndex, answer: l.args.current! }));
    // Everything after `from` up to each block has now been seen (earlier windows covered the rest), so the latest
    // update here is the answer. A block in the window with none here has its answer further back.
    for (const b of pending) {
      if (b < from) continue;
      const a = answerAt(updates, b);
      if (a !== undefined) out.set(b, a);
    }
    pending = pending.filter((b) => !out.has(b));
    if (pending.some((b) => b >= from)) {
      to = from - 1n;
      span = span * 8n < logRange ? span * 8n : logRange;
    } else {
      to = pending[0];
      span = window;
    }
  }
  return out;
}

/**
 * The oracle's price at the end of each block. Rebuilt from feed logs when the oracle is a vault-free
 * MorphoChainlinkOracleV2; any block that can't be (another oracle, a feed that doesn't log) is read from archive state
 * instead. Blocks neither can price are left out.
 */
export async function readOraclePrices(
  client: PublicClient,
  oracle: Address,
  blocks: readonly bigint[],
  opts: { fromBlock: bigint },
): Promise<Map<bigint, bigint>> {
  const out = new Map<bigint, bigint>();
  const config = await readChainlinkOracle(client, oracle).catch(() => null);
  if (config && !config.hasVaults) {
    const feeds = [config.baseFeed1, config.baseFeed2, config.quoteFeed1, config.quoteFeed2].filter((f) => !isZero(f));
    const answers = new Map(
      await Promise.all(
        feeds.map(
          async (f) =>
            [f.toLowerCase(), await readFeedAnswers(client, f, blocks, opts.fromBlock).catch(() => new Map<bigint, bigint>())] as const,
        ),
      ),
    );
    for (const b of blocks) {
      const p = chainlinkOraclePrice(config, (f) => answers.get(f.toLowerCase())?.get(b));
      if (p !== undefined) out.set(b, p);
    }
  }
  const rest = blocks.filter((b) => !out.has(b));
  const archived = await Promise.all(
    rest.map((b) =>
      client.readContract({ address: oracle, abi: oracleAbi, functionName: "price", blockNumber: b }).catch(() => undefined),
    ),
  );
  rest.forEach((b, i) => {
    const p = archived[i];
    if (p !== undefined) out.set(b, p);
  });
  return out;
}
