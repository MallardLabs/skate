import { encodeFunctionData, type Address, type Hex, type PrivateKeyAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import { cacheGet, cachePut } from '../cache';
import type { Env } from '../env';
import type { FeedKey, KeeperAction, KeeperAlign, KeeperRunSummary } from '../types';
import { keeperStore } from '../state';
import { readFeeds, shortError, signingClient } from './chain';
import { accruedFeedApy } from '../yields';
import { ACCRUED_FEEDS, FEED_ABI, FEED_KEYS, MARKET_MAKER_ABI, marketMaker, syrupApy, testnetFeeds } from './config';
import { accruedRound, ANCHOR_WINDOW_S, decideUpdate, jumpBps, MAINNET_HEARTBEAT_S, MAX_AHEAD_S, MAX_WINDOW_MOVE_BPS, type RoundData } from './decide';
import { alertOperator, type OpsAlert } from './ops';
import { keeperSender, receiptWait, signAndSend, type Sender } from './send';

const LAST_RUN_KEY = 'keeper:lastRun:v1';
const RECEIPT_TIMEOUT_MS = 20_000;
/**
 * Each feed's testnet answer when its current ANCHOR_WINDOW_S window began, and when that was (unix ms); and the newest
 * mainnet round the feed took (`mainnetAt`, its updatedAt in unix seconds), which no older round may replace.
 */
const ANCHORS_KEY = 'keeper:anchors:v1';
type Anchors = Partial<Record<FeedKey, { answer: string; at: number; mainnetAt?: number }>>;

/** Isolate-local copy; the Cache API copy lets other isolates (e.g. the one serving /v1/keeper/status) see it. */
let lastRun: KeeperRunSummary | null = null;

export async function getLastRun(): Promise<KeeperRunSummary | null> {
  const cachedRun = await cacheGet<KeeperRunSummary>(LAST_RUN_KEY);
  if (cachedRun && (!lastRun || cachedRun.startedAt >= lastRun.startedAt)) return cachedRun;
  return lastRun;
}

/** Accepts the key with or without 0x; returns null if unset or malformed. */
export function normalizePrivateKey(pk: string | undefined): Hex | null {
  const s = pk?.trim();
  if (!s) return null;
  const hex = s.startsWith('0x') ? s : `0x${s}`;
  return /^0x[0-9a-fA-F]{64}$/.test(hex) ? (hex as Hex) : null;
}

/** Derived accounts, per isolate: deriving one costs a public-key computation, which status requests shouldn't redo. */
const accounts = new Map<Hex, PrivateKeyAccount>();

/** The keeper's account for a normalized key, derived once per isolate. Throws on a key outside the curve's range. */
export function keeperAccount(pk: Hex): PrivateKeyAccount {
  let a = accounts.get(pk);
  if (!a) accounts.set(pk, (a = privateKeyToAccount(pk)));
  return a;
}

/** The keeper's address for KEEPER_PK, or null when it is unset, malformed or can't sign. */
export function keeperAddress(env: Pick<Env, 'KEEPER_PK'>): Address | null {
  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!pk) return null;
  try {
    return keeperAccount(pk).address;
  } catch {
    return null;
  }
}

/** A sender for `account` on the signing RPC (see ./send.ts), and the client its reads and receipts go through. */
export function signingSender(env: Env, account: PrivateKeyAccount) {
  const client = signingClient(env);
  const send: Sender = keeperSender(client, account.address, signAndSend(client, account, robinhoodTestnet));
  return { client, send };
}

/** @param opts.deadline Unix ms the minute's chain must be done by: receipt waits end by then, and no alignment starts after. */
export async function runKeeper(env: Env, opts: { deadline?: number } = {}): Promise<KeeperRunSummary> {
  const startedAt = Date.now();
  const finish = async (
    keeper: string | null,
    results: KeeperAction[],
    error?: string,
    align?: KeeperAlign,
  ): Promise<KeeperRunSummary> => {
    const summary: KeeperRunSummary = {
      startedAt,
      durationMs: Date.now() - startedAt,
      keeper,
      results,
      ...(error && { error }),
      ...(align && { align }),
    };
    lastRun = summary;
    await cachePut(LAST_RUN_KEY, summary, 86_400);
    console.log(formatSummary(summary));
    return summary;
  };

  const pk = normalizePrivateKey(env.KEEPER_PK);
  if (!pk) return finish(null, [], env.KEEPER_PK ? 'KEEPER_PK is malformed; skipping run' : 'KEEPER_PK not set; skipping run');
  const account = keeperAccount(pk);

  const configured = testnetFeeds(env);
  if (!FEED_KEYS.some((k) => configured[k])) {
    return finish(account.address, FEED_KEYS.map((feed) => ({ feed, action: 'skipped', reason: `FEED_${feed} not set` })));
  }

  // The testnet side (the rounds the move bounds measure against, and the block) from the RPC the keeper signs from;
  // mainnet's rounds only where two providers agree.
  const { client: publicClient, send } = signingSender(env, account);
  const store = keeperStore(env);
  const readAnchors = () => store.get<Anchors>(ANCHORS_KEY);
  const [snapshot, saved] = await Promise.all([
    readFeeds(env, { testnet: publicClient, agree: true }),
    readAnchors().catch(readAnchors).then((anchors) => ({ anchors }), (err: unknown) => ({ err })),
  ]);
  const blockTs = snapshot.testnetBlockTimestamp;
  if (blockTs === null) return finish(account.address, [], 'testnet RPC unavailable (no latest block)');
  // The bounds fail closed: without them an older round or a bigger move could be copied, and the put below would
  // overwrite them. The read gets one retry; when both fail this minute copies nothing, and the next run reads again.
  if ('err' in saved) return finish(account.address, [], `${ANCHORS_KEY} unreadable (${shortError(saved.err)}); copying nothing`);
  const anchors: Anchors = saved.anchors ?? {};
  let anchorsChanged = false;
  const alerts: OpsAlert[] = [];

  const nowMs = Date.now();
  const results: KeeperAction[] = [];
  const sent: { index: number; hash: Hex }[] = [];

  // Sequential sends with a locally tracked nonce: no reliance on the RPC's pending-nonce view between txs.
  for (const f of snapshot.feeds) {
    if (!f.testnetAddress) {
      results.push({ feed: f.key, action: 'skipped', reason: `FEED_${f.key} not set` });
      continue;
    }
    const selfAccrued = ACCRUED_FEEDS.includes(f.key);
    if (!f.mainnetAddress && !selfAccrued) {
      results.push({ feed: f.key, action: 'skipped', reason: 'no mainnet feed to mirror' });
      continue;
    }
    let source = f.mainnet;
    let accrued = false;
    if (selfAccrued && f.testnet) {
      // No mainnet round to copy each day: the keeper's own, the last one grown at the token's live yield.
      const apy = await accruedFeedApy(env, f.key);
      if (apy !== null) {
        source = accruedRound(f.testnet, apy, blockTs, MAINNET_HEARTBEAT_S);
        accrued = true;
      }
    }
    if (!source && f.testnet && f.key === 'SYRUPUSDG') {
      // Mainnet exchange rate unreadable: keep the yield accruing, a round a heartbeat as mainnet's own, rather than
      // let the feed go stale while mainnet's doesn't.
      source = accruedRound(f.testnet, syrupApy(env), blockTs, MAINNET_HEARTBEAT_S);
      accrued = true;
    }
    if (!source || !f.testnet) {
      results.push({ feed: f.key, action: 'failed', error: f.error ?? 'feed read failed' });
      continue;
    }
    // The window's anchor: where the testnet feed stood when it began, a new one every ANCHOR_WINDOW_S. The keeper never
    // copies an answer further from it than MAX_WINDOW_MOVE_BPS, so one that far was set by hand (a move it refused,
    // found real): a new window starts there.
    let anchor = anchors[f.key];
    const setByHand = !!anchor && f.testnet.answer > 0n && jumpBps(BigInt(anchor.answer), f.testnet.answer) > MAX_WINDOW_MOVE_BPS;
    if (f.testnet.answer > 0n && (!anchor || nowMs - anchor.at >= ANCHOR_WINDOW_S * 1000 || setByHand)) {
      anchors[f.key] = anchor = { ...anchor, answer: f.testnet.answer.toString(), at: nowMs };
      anchorsChanged = true;
    }
    // The newest mainnet round the feed took. One past the testnet clock is no round it took (an older keeper stored any
    // agreed updatedAt) and would refuse every later one, so it counts as none until the next round taken replaces it.
    const cursor = anchor?.mainnetAt !== undefined && anchor.mainnetAt <= Number(blockTs + MAX_AHEAD_S) ? anchor.mainnetAt : undefined;
    // A mainnet round the feed took (copied, or already holding its answer): no older round replaces it. An accrued
    // round is the keeper's own, not mainnet's, and one ahead of the testnet clock was refused.
    const took = (round: RoundData, answer: string) => {
      const a = anchors[f.key];
      if (accrued || round.updatedAt > blockTs + MAX_AHEAD_S || (cursor !== undefined && cursor >= Number(round.updatedAt))) return;
      anchors[f.key] = { ...(a ?? { answer, at: nowMs }), mainnetAt: Number(round.updatedAt) };
      anchorsChanged = true;
    };
    const decision = decideUpdate({
      mainnet: source,
      testnet: f.testnet,
      testnetBlockTimestamp: blockTs,
      ...(anchor && { anchor: BigInt(anchor.answer) }),
      ...(!accrued && cursor !== undefined && { lastMainnetAt: BigInt(cursor) }),
    });
    if (!decision.update) {
      if (source.answer === f.testnet.answer && source.decimals === f.testnet.decimals) took(source, f.testnet.answer.toString());
      results.push({ feed: f.key, action: 'skipped', reason: decision.reason });
      if (decision.moveBps !== undefined) {
        const pct = Math.round(Number(decision.moveBps) / 100);
        const where = decision.reason.includes('window') ? 'this window' : 'from the testnet feed';
        alerts.push({ key: `keeper:move:${f.key}`, text: `${f.key} moved ${pct}% ${where} on mainnet, and the keeper won't copy it. Set it by hand if it's real.` });
      }
      continue;
    }
    try {
      const data = encodeFunctionData({ abi: FEED_ABI, functionName: 'setAnswer', args: [decision.answer, decision.publishedAt] });
      const hash = await send(f.testnetAddress, data, 'feed');
      took(source, decision.answer.toString());
      sent.push({ index: results.length, hash });
      results.push({
        feed: f.key,
        action: 'updated',
        txHash: hash,
        answer: decision.answer.toString(),
        publishedAt: Number(decision.publishedAt),
        clamped: decision.clamped,
        reason: decision.reason,
        ...(accrued && { accrued }),
      });
    } catch (err) {
      results.push({ feed: f.key, action: 'failed', error: shortError(err) });
    }
  }

  await Promise.all(
    sent.map(async ({ index, hash }) => {
      const feed = results[index]!.feed;
      try {
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
        if (receipt.status !== 'success') results[index] = { feed, action: 'failed', error: `tx ${hash} reverted` };
      } catch (err) {
        results[index] = { feed, action: 'failed', error: `tx ${hash}: ${shortError(err)}` };
      }
    }),
  );

  // After the oracle moves (and after users' own trades), pull the pools back to it, as mainnet arbitrageurs would.
  const mm = marketMaker(env);
  let align: KeeperAlign | undefined;
  if (mm && Date.now() > (opts.deadline ?? Infinity)) {
    align = { action: 'skipped', reason: 'out of time' };
  } else if (mm) {
    try {
      const pools = await publicClient.readContract({ address: mm, abi: MARKET_MAKER_ABI, functionName: 'misaligned' });
      if (pools.length === 0) {
        align = { action: 'skipped', reason: 'pools at the oracle price' };
      } else {
        const hash = await send(mm, encodeFunctionData({ abi: MARKET_MAKER_ABI, functionName: 'alignAll' }), 'align');
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
        align =
          receipt.status === 'success'
            ? { action: 'aligned', pools: pools.map(Number), txHash: hash }
            : { action: 'failed', error: `tx ${hash} reverted` };
      }
    } catch (err) {
      align = { action: 'failed', error: shortError(err) };
    }
  }

  if (anchorsChanged) await store.put(ANCHORS_KEY, anchors, 7 * 86_400).catch((err) => console.error('[keeper] anchors not saved:', shortError(err)));
  await alertOperator(env, store, alerts);
  return finish(account.address, results, undefined, align);
}

export function formatSummary(s: KeeperRunSummary): string {
  const head = `[keeper] ${s.keeper ?? 'no key'} ${s.durationMs}ms`;
  if (s.error) return `${head}: ${s.error}`;
  const parts = s.results.map((r) => {
    if (r.action === 'updated') {
      const notes = `${r.clamped ? ' (clamped)' : ''}${r.accrued ? ' (accrued at SYRUP_APY)' : ''}`;
      return `${r.feed} ${r.reason} ${r.answer}@${r.publishedAt}${notes} ${r.txHash}`;
    }
    if (r.action === 'skipped') return `${r.feed} skipped (${r.reason})`;
    return `${r.feed} FAILED (${r.error})`;
  });
  const a = s.align;
  if (a) {
    if (a.action === 'aligned') parts.push(`pools ${a.pools.join(',')} aligned ${a.txHash}`);
    else if (a.action === 'skipped') parts.push(`align skipped (${a.reason})`);
    else parts.push(`align FAILED (${a.error})`);
  }
  return `${head}: ${parts.join(' | ')}`;
}
