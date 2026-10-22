import { alertsMessage as workerMessage } from "@skate/worker/client";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import workerAlertsConfig from "../../../worker/src/alerts/config.ts?raw";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  alertsActive,
  alertsErrorText,
  alertsMessage,
  LINK_TTL_MS,
  linkStatusQuery,
  readAlertSettings,
  requestTelegramLink,
  setTelegramThreshold,
  telegramLinkStatus,
  telegramMaybeOn,
  telegramRow,
  turnAlertsOff,
  unlinkTelegram,
  withLink,
  withLinkStatus,
  withUnlinked,
  type AlertSettings,
} from "./alerts";

const ADDR = "0x48b8dEC6329b6514a56BF98aC2188602D4709cF7";
const DOMAIN = "skate.mallard.workers.dev";
const NONCE = { nonce: "AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB", expires: 1_800_000_000, chainId: 46630 };
const TOKEN = "abcdefghijklmnopqrstuvwxyz012345";

/** A fake worker: answers the nonce, records each request. */
function worker(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; body: Record<string, unknown> | null; method: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/v1/alerts/telegram/nonce")) return Response.json(NONCE);
      return answer(url, init);
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("the signed messages match the worker's, byte for byte", () => {
  it.each([
    ["link", 1.15],
    ["threshold", 1.05],
    ["unlink", undefined],
  ] as const)("%s", (action, threshold) => {
    const f = { action, domain: DOMAIN, chainId: 46630, address: ADDR, threshold, nonce: NONCE.nonce, expires: NONCE.expires };
    expect(alertsMessage(f)).toBe(workerMessage(f));
  });
});

describe("linking Telegram (B:L-37)", () => {
  it("signs the worker's nonce, domain and chain, and returns the link with its token", async () => {
    // The worker's expiresAt is on its own clock: the link's time here runs from when the answer arrived.
    const calls = worker(() => Response.json({ url: `https://t.me/SkateAlertsBot?start=${TOKEN}`, expiresAt: 1 }));
    const sign = vi.fn(async (_m: string) => "0xsig");
    const before = Date.now();
    const link = await requestTelegramLink(ADDR, 1.15, sign, DOMAIN);
    expect(link).toEqual({ url: `https://t.me/SkateAlertsBot?start=${TOKEN}`, token: TOKEN, expiresAt: expect.any(Number) });
    expect(link.expiresAt).toBeGreaterThanOrEqual(before + LINK_TTL_MS);
    expect(link.expiresAt).toBeLessThanOrEqual(Date.now() + LINK_TTL_MS);
    expect(sign).toHaveBeenCalledWith(alertsMessage({ action: "link", domain: DOMAIN, chainId: 46630, address: ADDR, threshold: 1.15, nonce: NONCE.nonce, expires: NONCE.expires }));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toMatch(/\/v1\/alerts\/telegram\/link$/);
    expect(post.body).toEqual({ address: ADDR, threshold: 1.15, domain: DOMAIN, nonce: NONCE.nonce, expires: NONCE.expires, signature: "0xsig" });
  });

  it("isn't on until the worker says the chat pressed Start", () => {
    const s: AlertSettings = { enabled: true, threshold: 1.15, browser: false };
    const pending = withLink(s, { token: TOKEN, expiresAt: Date.now() + 60_000 }, 1.15);
    expect(pending.telegramLinkedAt).toBeUndefined();
    expect(alertsActive(pending, "default")).toBe(false);
    expect(withLinkStatus(pending, TOKEN, "pending")).toBe(pending);
    const linked = withLinkStatus(pending, TOKEN, "linked", { now: 123 });
    expect(linked.telegramLinkedAt).toBe(123);
    expect(linked.telegramThreshold).toBe(1.15);
    expect(linked.telegramPending).toBeUndefined();
    expect(alertsActive(linked, "default")).toBe(true);
    const gone = withLinkStatus(pending, TOKEN, "expired");
    expect(gone.telegramPending).toBeUndefined();
    expect(alertsActive(gone, "default")).toBe(false);
  });

  it("reads the link's status by its token", async () => {
    const calls = worker(() => Response.json({ status: "linked" }));
    expect(await telegramLinkStatus(TOKEN)).toBe("linked");
    expect(calls[0]!.url).toMatch(new RegExp(`/v1/alerts/telegram/link\\?token=${TOKEN}$`));
  });
});

describe("the worker decides when a link is done (B:L-37)", () => {
  const NOW = 1_800_000_000_000;
  const base: AlertSettings = { enabled: true, threshold: 1.15, browser: false };
  /** A link opened `ago` ms before NOW; its time here is up LINK_TTL_MS after that. */
  const opened = (ago: number, s = base) => withLink(s, { token: TOKEN, expiresAt: NOW - ago + LINK_TTL_MS }, 1.15);

  it("gives a link as long as the worker does", () => {
    const ttl = /export const LINK_TTL_S = ([\d_ *]+);/.exec(workerAlertsConfig)?.[1];
    expect(ttl, "LINK_TTL_S in apps/worker/src/alerts/config.ts").toBeDefined();
    expect(ttl!.split("*").reduce((a, x) => a * Number(x.trim().replace(/_/g, "")), 1000)).toBe(LINK_TTL_MS);
  });

  it("a link that finishes after its time is up here is on", () => {
    // Start pressed at minute 1, the tab back at minute 15.5: the worker still says linked (its mark runs from the use).
    const s = withLinkStatus(opened(15.5 * 60_000), TOKEN, "linked", { now: NOW });
    expect(s.telegramLinkedAt).toBe(NOW);
    expect(s.telegramPending).toBeUndefined();
  });

  it("keeps asking the worker after the link's time is up here, in the background too", async () => {
    const calls = worker(() => Response.json({ status: "linked" }));
    const pending = withLink(base, { token: TOKEN, expiresAt: Date.now() - 60_000 }, 1.15).telegramPending!;
    const options = linkStatusQuery(pending);
    expect(options.refetchIntervalInBackground).toBe(true);
    const client = new QueryClient();
    const observer = new QueryObserver(client, options);
    const stop = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe("linked"));
      expect(calls.some((c) => c.url.includes(`token=${TOKEN}`))).toBe(true);
    } finally {
      stop();
      client.clear();
    }
  });

  it("polls until the worker gives a final answer", () => {
    const interval = linkStatusQuery(opened(0).telegramPending!).refetchInterval as (q: { state: { data: unknown } }) => number | false;
    expect(interval({ state: { data: undefined } })).toBeGreaterThan(0);
    expect(interval({ state: { data: "pending" } })).toBeGreaterThan(0);
    expect(interval({ state: { data: "linked" } })).toBe(false);
    expect(interval({ state: { data: "expired" } })).toBe(false);
  });

  it("ignores an answer about another link", () => {
    const s = opened(0);
    expect(withLinkStatus(s, "another-token", "linked", { now: NOW })).toBe(s);
  });

  it("an expired link that may have been used may still be on: off and the row still unlink", () => {
    // Never heard "pending" (the app was closed), or last heard it too long ago: the worker's used mark may have run out.
    for (const lastPendingAt of [undefined, NOW - 14 * 60_000]) {
      const s = withLinkStatus(opened(20 * 60_000), TOKEN, "expired", { now: NOW, lastPendingAt });
      expect(s.telegramPending).toBeUndefined();
      expect(s.telegramMaybeLinked, String(lastPendingAt)).toBe(true);
      expect(telegramMaybeOn(s)).toBe(true);
      expect(alertsActive(s, "default")).toBe(false);
      expect(telegramRow(s, { available: true })).toEqual({ hint: "Not confirmed.", action: "off" });
    }
  });

  it("a link heard waiting a moment ago, then gone, was never used", () => {
    const s = withLinkStatus(opened(15 * 60_000), TOKEN, "expired", { now: NOW, lastPendingAt: NOW - 5_000 });
    expect(s.telegramMaybeLinked).toBeUndefined();
    expect(telegramMaybeOn(s)).toBe(false);
    expect(telegramRow(s, { available: true, botUsername: "SkateAlertsBot" })).toEqual({ hint: "@SkateAlertsBot", action: "connect" });
  });

  it("a confirmed link clears the mark, an unused one keeps it, and unlinking clears everything", () => {
    const maybe: AlertSettings = { ...base, telegramMaybeLinked: true };
    expect(withLinkStatus(opened(0, maybe), TOKEN, "linked", { now: NOW }).telegramMaybeLinked).toBeUndefined();
    expect(withLinkStatus(opened(60_000, maybe), TOKEN, "expired", { now: NOW, lastPendingAt: NOW - 3_000 }).telegramMaybeLinked).toBe(true);
    expect(withUnlinked(opened(0, maybe))).toEqual(base);
  });

  it("remembers the mark across reloads", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    store.set(`skate9.alerts.${ADDR.toLowerCase()}`, JSON.stringify({ ...base, telegramMaybeLinked: true }));
    expect(readAlertSettings(ADDR).telegramMaybeLinked).toBe(true);
  });
});

describe("the main off switch with Telegram on", () => {
  const linked: AlertSettings = { enabled: true, threshold: 1.15, browser: true, telegramLinkedAt: 1, telegramThreshold: 1.15 };
  /** turnAlertsOff against a settings store; `unlinked` is what the signed unlink does (false: it failed). */
  async function off(s: AlertSettings, telegram: boolean | undefined, unlinked: boolean) {
    let now = s;
    const update = (f: (x: AlertSettings) => AlertSettings) => void (now = f(now));
    const unlink = vi.fn(async () => {
      if (unlinked) update(withUnlinked);
      return unlinked;
    });
    await turnAlertsOff(s, telegram, update, unlink);
    return { settings: now, unlink };
  }

  it("stops this browser at once and keeps Telegram, with its error and a Turn off, when the worker can't be reached", async () => {
    // The config couldn't be read either (undefined): the unlink is still tried.
    const { settings, unlink } = await off(linked, undefined, false);
    expect(unlink).toHaveBeenCalledOnce();
    expect(settings.enabled).toBe(false);
    expect(settings.telegramLinkedAt).toBe(1);
    expect(telegramRow(settings, { available: undefined, error: "Couldn't reach the alerts service." })).toEqual({
      hint: "Couldn't reach the alerts service.",
      action: "off",
    });
  });

  it("unlinks, then shows Telegram off", async () => {
    const { settings } = await off(linked, true, true);
    expect(settings.enabled).toBe(false);
    expect(telegramMaybeOn(settings)).toBe(false);
  });

  it("skips the unlink only when the worker has no Telegram", async () => {
    const { settings, unlink } = await off(linked, false, true);
    expect(unlink).not.toHaveBeenCalled();
    expect(settings).toEqual({ enabled: false, threshold: 1.15, browser: true });
  });

  it("offers Connect only when the worker has Telegram", () => {
    const fresh: AlertSettings = { enabled: true, threshold: 1.15, browser: false };
    expect(telegramRow(fresh, { available: undefined }).action).toBeNull();
    expect(telegramRow(fresh, { available: false }).action).toBeNull();
    expect(telegramRow(linked, { available: false }).action).toBeNull();
    expect(telegramRow(fresh, { available: true }).action).toBe("connect");
  });
});

describe("the off switch and the level reach the worker (B:L-37)", () => {
  it("unlinks with a signed unlink request", async () => {
    const calls = worker(() => Response.json({ unlinked: 1 }));
    const sign = vi.fn(async (_m: string) => "0xsig");
    await unlinkTelegram(ADDR, sign, DOMAIN);
    expect(sign).toHaveBeenCalledWith(alertsMessage({ action: "unlink", domain: DOMAIN, chainId: 46630, address: ADDR, nonce: NONCE.nonce, expires: NONCE.expires }));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toMatch(/\/v1\/alerts\/telegram\/unlink$/);
    expect(post.body).toEqual({ address: ADDR, domain: DOMAIN, nonce: NONCE.nonce, expires: NONCE.expires, signature: "0xsig" });
  });

  it("changes the level with a signed threshold request", async () => {
    const calls = worker(() => Response.json({ updated: 1 }));
    await setTelegramThreshold(ADDR, 1.05, async () => "0xsig", DOMAIN);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toMatch(/\/v1\/alerts\/telegram\/threshold$/);
    expect(post.body).toMatchObject({ address: ADDR, threshold: 1.05 });
  });
});

describe("errors in plain words (B:L-38)", () => {
  it("a refused signature (a contract wallet the worker can't check, say) isn't a network error", async () => {
    worker(() => Response.json({ error: "Signature not accepted. Sign with the connected wallet." }, { status: 401 }));
    const e = await requestTelegramLink(ADDR, 1.15, async () => "0xsig", DOMAIN).catch((x: unknown) => x);
    expect(alertsErrorText(e)).toBe("Signature not accepted.");
  });

  it("names rate limits and an unreachable service", async () => {
    worker(() => new Response("{}", { status: 429 }));
    expect(alertsErrorText(await unlinkTelegram(ADDR, async () => "0xsig", DOMAIN).catch((x: unknown) => x))).toBe("Too many tries. Wait a few minutes.");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(alertsErrorText(await unlinkTelegram(ADDR, async () => "0xsig", DOMAIN).catch((x: unknown) => x))).toBe("Couldn't reach the alerts service.");
  });
});
