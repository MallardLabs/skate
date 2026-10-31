import { createPublicClient, createTransport, http, shouldThrow, type Address, type Chain, type PublicClient, type Transport } from 'viem';
import { robinhood, robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { chainChecked, errorMessage, forgetChainIds } from '../http';
import type { FeedKey, FeedReading } from '../types';
import { DEFAULT_MAINNET_RPC, DEFAULT_TESTNET_RPC, FEED_ABI, FEED_KEYS, MAINNET_FEEDS, testnetFeeds } from './config';
import type { RoundData } from './decide';

const RPC_TIMEOUT_MS = 8_000;
/** An entry's one retry comes this long after its failure, whatever a Retry-After header asks. */
const RETRY_DELAY_MS = 250;
/** An entry that failed is asked after the others for this long (about a run), in this isolate. */
const FAILED_FOR_MS = 60_000;
/** The signing client polls for receipts this often (the chain makes several blocks a second). */
const POLLING_MS = 500;

/** When each RPC entry last failed (not a revert), per isolate. */
const failedAt = new Map<string, number>();

export function forgetKeeperRpcFailures(): void {
  failedAt.clear();
  forgetChainIds();
}

/** A comma-separated `*_RPC_URL` value as a list (`fallbackUrl` when empty). */
export function rpcList(urls: string | undefined, fallbackUrl: string): string[] {
  const list = (urls || '').split(',').map((u) => u.trim()).filter(Boolean);
  return list.length ? list : [fallbackUrl];
}

/** fetch without the Retry-After header: viem would wait it out before its retry, holding up the whole minute's chain. */
const withoutRetryAfter: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (!res.headers.has('retry-after')) return res;
  const headers = new Headers(res.headers);
  headers.delete('retry-after');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

/**
 * The keeper's transport over an RPC list. Each request asks the entries in order, except that one which failed in the
 * last FAILED_FOR_MS goes last, so a run doesn't keep waiting on an RPC that's down. An entry gets one quick retry
 * (RETRY_DELAY_MS, never a Retry-After wait), and the list is walked once: no retries nested on top. A revert is
 * the chain's answer, so it is thrown at once and counts against no entry. With `checkChain`, an entry that answers
 * eth_chainId for another chain than the client's counts as failed (http.ts chainChecked).
 */
export function keeperTransport(urls: readonly string[], batch = false, checkChain = false): Transport {
  return ({ chain, timeout = RPC_TIMEOUT_MS }) => {
    const entries = urls.map((url) => {
      const t = http(url, { timeout, retryCount: 1, retryDelay: RETRY_DELAY_MS, batch, fetchFn: withoutRetryAfter });
      return { url, transport: (checkChain ? chainChecked(url, t) : t)({ chain, timeout }) };
    });
    const request = (async ({ method, params }: { method: string; params?: unknown }) => {
      const now = Date.now();
      const failedLately = (url: string) => (failedAt.get(url) ?? 0) > now - FAILED_FOR_MS;
      const order = [...entries.filter((e) => !failedLately(e.url)), ...entries.filter((e) => failedLately(e.url))];
      let last: unknown;
      for (const e of order) {
        try {
          return await e.transport.request({ method, params } as never);
        } catch (err) {
          if (shouldThrow(err as Error)) throw err;
          failedAt.set(e.url, Date.now());
          last = err;
        }
      }
      throw last;
    }) as ReturnType<Transport>['request'];
    return createTransport({ key: 'keeper', name: 'Keeper RPC', type: 'keeper', retryCount: 0, timeout, request });
  };
}

/**
 * `*_RPC_URL` vars accept a comma-separated list. Robinhood's public RPCs intermittently reject requests from
 * Cloudflare egress ("RPC Request failed"), so production lists dRPC / thirdweb after them for reads that sign nothing.
 */
function rpcTransport(urls: string | undefined, fallbackUrl: string, batch = false): Transport {
  return keeperTransport(rpcList(urls, fallbackUrl), batch);
}

export function mainnetClient(env: Env): PublicClient {
  return createPublicClient({ chain: robinhood, transport: rpcTransport(env.MAINNET_RPC_URL, DEFAULT_MAINNET_RPC) });
}

export function testnetTransport(env: Env) {
  return rpcTransport(env.TESTNET_RPC_URL, DEFAULT_TESTNET_RPC);
}

/** `batch`: send each tick's calls as one JSON-RPC batch, for reads that fan out into many calls at once. */
export function testnetClient(env: Env, batch = false): PublicClient {
  return createPublicClient({ chain: robinhoodTestnet, transport: rpcTransport(env.TESTNET_RPC_URL, DEFAULT_TESTNET_RPC, batch) });
}

/**
 * The one RPC the keeper signs from: KEEPER_RPC_URL (a private one, set as a secret), else the first entry of
 * TESTNET_RPC_URL, Robinhood's own. Everything that leads to a signature is read here, and every transaction is sent
 * here, never through a third-party fallback that could answer with something else (a trim contract, a quote, a nonce,
 * an account to call). When it fails, the step waits for the next run.
 */
export function signingUrl(env: Pick<Env, 'KEEPER_RPC_URL' | 'TESTNET_RPC_URL'>): string {
  return env.KEEPER_RPC_URL?.trim() || rpcList(env.TESTNET_RPC_URL, DEFAULT_TESTNET_RPC)[0]!;
}

export function signingTransport(env: Pick<Env, 'KEEPER_RPC_URL' | 'TESTNET_RPC_URL'>): Transport {
  return keeperTransport([signingUrl(env)]);
}

export function signingClient(env: Pick<Env, 'KEEPER_RPC_URL' | 'TESTNET_RPC_URL'>): PublicClient {
  return createPublicClient({ chain: robinhoodTestnet, transport: signingTransport(env), pollingInterval: POLLING_MS }) as PublicClient;
}

export interface FeedSnapshot {
  key: FeedKey;
  /** Null when there is no mainnet feed to mirror (see MAINNET_FEEDS). */
  mainnetAddress: Address | null;
  testnetAddress: Address | null;
  mainnet: RoundData | null;
  testnet: RoundData | null;
  error?: string;
}

export interface FeedsSnapshot {
  feeds: FeedSnapshot[];
  /** Latest testnet block timestamp (seconds); null if the testnet RPC failed. */
  testnetBlockTimestamp: bigint | null;
}

/**
 * One Multicall3 batch per chain: latestRoundData() + decimals() for every feed, plus the latest testnet block. The
 * testnet client defaults to the env's list; the keeper passes its signing client. With `agree`, mainnet is read from
 * each of MAINNET_RPC_URL's entries on its own and a round counts only where two of them answer alike.
 */
export async function readFeeds(env: Env, opts: { testnet?: PublicClient; mainnet?: PublicClient; agree?: boolean } = {}): Promise<FeedsSnapshot> {
  const testAddrs = testnetFeeds(env);
  const testKeys = FEED_KEYS.filter((k) => testAddrs[k]);
  const mainKeys = FEED_KEYS.filter((k) => MAINNET_FEEDS[k]);
  const testnet = opts.testnet ?? testnetClient(env);
  const mainAddrs = mainKeys.map((k) => MAINNET_FEEDS[k]!);

  const [mainRes, testRes, blockRes] = await Promise.allSettled([
    opts.agree ? readAgreedRounds(rpcList(env.MAINNET_RPC_URL, DEFAULT_MAINNET_RPC), mainAddrs) : readRounds(opts.mainnet ?? mainnetClient(env), mainAddrs),
    testKeys.length ? readRounds(testnet, testKeys.map((k) => testAddrs[k]!)) : Promise.resolve([]),
    testKeys.length ? testnet.getBlock({ blockTag: 'latest' }) : Promise.resolve(null),
  ]);

  const feeds = FEED_KEYS.map((key): FeedSnapshot => {
    const errors: string[] = [];
    let mainnet: RoundData | null = null;
    const mi = mainKeys.indexOf(key);
    if (mi >= 0) {
      if (mainRes.status === 'fulfilled') {
        const r = mainRes.value[mi]!;
        if (r instanceof Error) errors.push(`mainnet: ${r.message}`);
        else mainnet = r;
      } else errors.push(`mainnet: ${errorMessage(mainRes.reason)}`);
    }

    let testnet: RoundData | null = null;
    const ti = testKeys.indexOf(key);
    if (ti >= 0) {
      if (testRes.status === 'fulfilled') {
        const r = testRes.value[ti]!;
        if (r instanceof Error) errors.push(`testnet: ${r.message}`);
        else testnet = r;
      } else errors.push(`testnet: ${errorMessage(testRes.reason)}`);
    }

    return {
      key,
      mainnetAddress: MAINNET_FEEDS[key] ?? null,
      testnetAddress: testAddrs[key],
      mainnet,
      testnet,
      ...(errors.length && { error: errors.join('; ') }),
    };
  });

  return {
    feeds,
    testnetBlockTimestamp: blockRes.status === 'fulfilled' && blockRes.value ? blockRes.value.timestamp : null,
  };
}

/**
 * Each feed's round as at least two of `urls` report it alike (one, when only one is configured): the newest such
 * round. A single provider that lies, or lags, can't make the keeper copy its answer.
 */
export async function readAgreedRounds(urls: readonly string[], addresses: Address[]): Promise<(RoundData | Error)[]> {
  const per = await Promise.allSettled(
    urls.map((url) => readRounds(createPublicClient({ chain: robinhood, transport: keeperTransport([url]) }) as PublicClient, addresses)),
  );
  const need = Math.min(2, urls.length);
  return addresses.map((_, i) => {
    const rounds = per.flatMap((p) => (p.status === 'fulfilled' && !(p.value[i] instanceof Error) ? [p.value[i] as RoundData] : []));
    const alike = new Map<string, { round: RoundData; n: number }>();
    for (const r of rounds) {
      const key = `${r.answer}:${r.updatedAt}:${r.decimals}`;
      const g = alike.get(key) ?? { round: r, n: 0 };
      g.n++;
      alike.set(key, g);
    }
    const agreed = [...alike.values()].filter((g) => g.n >= need).sort((a, b) => (b.round.updatedAt > a.round.updatedAt ? 1 : -1))[0];
    if (agreed) return agreed.round;
    if (rounds.length < need) return new Error(`${rounds.length} of ${urls.length} mainnet RPCs answered, ${need} must agree`);
    return new Error('mainnet RPCs disagree');
  });
}

/**
 * The value `read` gets from at least two of `urls`, each asked on its own (one, when only one is configured): the bar
 * readAgreedRounds sets for a copied feed round, for any other mainnet value the keeper signs (the vault rate). Throws
 * when too few answer, or they don't agree on one value. `chain`: the mainnet `urls` are on (Robinhood Chain's).
 */
export async function readAgreed<T>(
  urls: readonly string[],
  read: (client: PublicClient) => Promise<T>,
  key: (value: T) => string = String,
  chain: Chain = robinhood,
): Promise<T> {
  const per = await Promise.allSettled(urls.map((url) => read(createPublicClient({ chain, transport: keeperTransport([url]) }) as PublicClient)));
  const agreed = agreedValue(per.map((p) => (p.status === 'fulfilled' ? p.value : undefined)), key);
  if (agreed instanceof Error) throw agreed;
  return agreed;
}

/**
 * readAgreed's rule over answers already read, one per configured RPC (undefined: it gave none): the one value at
 * least min(2, answers) give alike, or an Error saying why there is none.
 */
export function agreedValue<T>(answers: readonly (T | undefined)[], key: (value: T) => string = String): T | Error {
  const need = Math.min(2, answers.length);
  const values = answers.filter((v): v is T => v !== undefined);
  const alike = new Map<string, { value: T; n: number }>();
  for (const v of values) {
    const g = alike.get(key(v)) ?? { value: v, n: 0 };
    g.n++;
    alike.set(key(v), g);
  }
  const agreed = [...alike.values()].filter((g) => g.n >= need);
  if (agreed.length === 1) return agreed[0]!.value;
  if (values.length < need) return new Error(`${values.length} of ${answers.length} mainnet RPCs answered, ${need} must agree`);
  return new Error('mainnet RPCs disagree');
}

async function readRounds(client: PublicClient, addresses: Address[]): Promise<(RoundData | Error)[]> {
  const results = await client.multicall({
    allowFailure: true,
    contracts: addresses.flatMap((address) => [
      { address, abi: FEED_ABI, functionName: 'latestRoundData' } as const,
      { address, abi: FEED_ABI, functionName: 'decimals' } as const,
    ]),
  });
  return addresses.map((_, i) => {
    const round = results[2 * i]!;
    const decimals = results[2 * i + 1]!;
    if (round.status === 'failure') return new Error(shortError(round.error));
    if (decimals.status === 'failure') return new Error(shortError(decimals.error));
    const [, answer, , updatedAt] = round.result as readonly [bigint, bigint, bigint, bigint, bigint];
    return { answer, updatedAt, decimals: Number(decimals.result) };
  });
}

export function toReading(address: Address, r: RoundData): FeedReading {
  return {
    address,
    answer: r.answer.toString(),
    price: Number(r.answer) / 10 ** r.decimals,
    decimals: r.decimals,
    updatedAt: Number(r.updatedAt),
  };
}

/** viem errors carry multi-line details; keep the headline. */
export function shortError(err: unknown): string {
  const e = err as { shortMessage?: string; message?: string } | undefined;
  return (e?.shortMessage ?? e?.message ?? String(err)).split('\n')[0]!.slice(0, 200);
}
