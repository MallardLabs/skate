export const UPSTREAM_TIMEOUT_MS = 6_000;

export class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** Fetch JSON with a hard timeout. Throws UpstreamError with a short, user-presentable message. */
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
    throw new UpstreamError(`${host} unreachable: ${(err as Error)?.message ?? String(err)}`);
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 160);
    throw new UpstreamError(`${host} HTTP ${res.status}${body ? `: ${body}` : ''}`);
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

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
