import { fallback, http, shouldThrow, type Transport } from 'viem';

export const UPSTREAM_TIMEOUT_MS = 6_000;

export class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/**
 * Fetch JSON with a hard timeout. Throws UpstreamError with a short, user-presentable message: the host and what went
 * wrong, never the upstream's body (a WAF page, a reflected parameter) or the URL.
 */
export async function fetchJson<T = unknown>(url: string, init: RequestInit = {}, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<T> {
  const host = new URL(url).host;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { accept: 'application/json', ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new UpstreamError(`${host} timed out after ${timeoutMs}ms`);
    throw new UpstreamError(`${host} unreachable: ${publicError(err)}`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamError(`${host} HTTP ${res.status}`);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new UpstreamError(`${host} returned invalid JSON`);
  }
}

export function postJson<T = unknown>(url: string, body: unknown, timeoutMs?: number): Promise<T> {
  return fetchJson<T>(
    url,
    { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } },
    timeoutMs,
  );
}

export const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

export function json(data: unknown, init: { status?: number; maxAge?: number } = {}): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: {
      ...CORS_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': init.maxAge ? `public, max-age=${init.maxAge}` : 'no-store',
    },
  });
}

/** Parse a numeric string/number; null for missing or non-finite values. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** A URL in error text: an RPC URL can carry a provider key in its path or query. */
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi;
/** A long hex or decimal run: a private key (noble prints a bad one in decimal), a raw signature or calldata. */
const SECRET_RE = /\b(?:0x)?[0-9a-f]{64,}\b|\b\d{40,}\b/gi;

/**
 * An error as a response may show it: viem's one-line `shortMessage` (or the message's first line), with URLs replaced
 * by <rpc> and long hex or decimal runs by <redacted>, so no RPC URL, request body or key ever reaches a client. Log the
 * error itself (console.error) for the detail.
 */
export function publicError(err: unknown): string {
  const e = err as { shortMessage?: unknown; message?: unknown } | null | undefined;
  const text = typeof e?.shortMessage === 'string' ? e.shortMessage : typeof e?.message === 'string' ? e.message : String(err);
  const line = text.split('\n')[0]!.replace(URL_RE, '<rpc>').replace(SECRET_RE, '<redacted>').trim();
  return line.slice(0, 200) || 'Error';
}

/** The message to put in a response or a run summary; the same as publicError. */
export const errorMessage = publicError;

/**
 * An error as a log line: its name and its whole message (viem's carries the status and the node's details), with URLs
 * and long hex or decimal runs redacted as publicError does them. viem leaves an RPC's URL in its messages, key and all
 * (2026-10-29 final review, HW-3), and the logs aren't secret.
 */
export function logError(err: unknown): string {
  const e = err as { name?: unknown; message?: unknown } | null | undefined;
  const text = typeof e?.message === 'string' ? e.message : String(err);
  const name = typeof e?.name === 'string' && e.name !== 'Error' ? `${e.name}: ` : '';
  return `${name}${text}`.replace(URL_RE, '<rpc>').replace(SECRET_RE, '<redacted>').slice(0, 2_000);
}

/** RPC entries that failed lately (per isolate), and when. They are tried last until FAILED_RPC_MS has passed. */
const failedRpc = new Map<string, number>();
const FAILED_RPC_MS = 30_000;

export function forgetRpcFailures(): void {
  failedRpc.clear();
  forgetChainIds();
}

/** What each RPC URL answered for eth_chainId, per isolate (chainChecked); a failed ask isn't kept. */
const chainIds = new Map<string, Promise<number>>();

export function forgetChainIds(): void {
  chainIds.clear();
}

/** An RPC that answers for another chain than its client's: refused like one that's down, so the next is asked. */
export class WrongChainError extends Error {
  constructor(want: number, got: number) {
    super(`RPC answers for chain ${got}, not ${want}`);
    this.name = 'WrongChainError';
  }
}

/**
 * `transport` to `url`, reading only once `url` has said, by eth_chainId, that it serves the client's chain: an entry
 * from another chain's list (a URL pasted into the wrong `*_RPC_URL`) fails like one that's down, and the next entry
 * is asked (2026-10-29 final review, F-15). Asked once per URL and isolate. A client without a chain isn't checked.
 */
export function chainChecked(url: string, transport: Transport): Transport {
  return (params) => {
    const t = transport(params);
    const want = params.chain?.id;
    if (want === undefined) return t;
    const request = (async (args: Parameters<typeof t.request>[0], options?: Parameters<typeof t.request>[1]) => {
      if (args.method !== 'eth_chainId') {
        let asked = chainIds.get(url);
        if (!asked) {
          const p = t.request({ method: 'eth_chainId' }).then((id) => {
            const n = Number(id);
            // An answer that isn't a chain id is a failed ask, not a chain: asked again next time.
            if (!Number.isSafeInteger(n)) throw new Error('eth_chainId answered no chain id');
            return n;
          });
          chainIds.set(url, (asked = p));
          p.catch(() => chainIds.get(url) === p && chainIds.delete(url));
        }
        const got = await asked;
        if (got !== want) throw new WrongChainError(want, got);
      }
      return t.request(args, options);
    }) as typeof t.request;
    return { ...t, request };
  };
}

/**
 * Transport for chain reads behind public routes: each comma-separated URL once per request, in order but with entries
 * that failed in the last FAILED_RPC_MS moved to the back, and no retries inside an entry or across the list. A page
 * view during an RPC outage then costs at most one attempt per entry, where the keeper's transport (retries at both
 * levels) would cost eight. `batch` sends each tick's calls as one JSON-RPC batch. The first answer is taken, with no
 * second reader: public routes trust the configured RPCs, and bound what they cache instead (markets.ts, yields.ts).
 * An entry on another chain is refused (chainChecked). Nothing signed is read here: the keeper signs from its own RPC
 * (keeper/chain.ts signingUrl).
 */
export function publicTransport(urls: string, opts: { batch?: boolean } = {}): Transport {
  const now = Date.now();
  const failedLately = (url: string) => (failedRpc.get(url) ?? 0) > now - FAILED_RPC_MS;
  const list = urls.split(',').map((u) => u.trim()).filter(Boolean);
  const ordered = [...list.filter((u) => !failedLately(u)), ...list.filter(failedLately)];
  const transports = ordered.map((url) => remembered(url, chainChecked(url, http(url, { timeout: UPSTREAM_TIMEOUT_MS, retryCount: 0, batch: !!opts.batch }))));
  return transports.length === 1 ? transports[0]! : fallback(transports, { retryCount: 0 });
}

/** `transport`, noting when a request to `url` fails for a reason the next entry could help with (not a revert). */
function remembered(url: string, transport: Transport): Transport {
  return (params) => {
    const t = transport(params);
    const request = (async (args: Parameters<typeof t.request>[0], options?: Parameters<typeof t.request>[1]) => {
      try {
        return await t.request(args, options);
      } catch (err) {
        if (!shouldThrow(err as Error)) failedRpc.set(url, Date.now());
        throw err;
      }
    }) as typeof t.request;
    return { ...t, request };
  };
}
