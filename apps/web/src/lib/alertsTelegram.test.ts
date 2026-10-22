import { alertsMessage as workerMessage } from "@skate/worker/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  alertsActive,
  alertsErrorText,
  alertsMessage,
  requestTelegramLink,
  setTelegramThreshold,
  telegramLinkStatus,
  unlinkTelegram,
  withLink,
  withLinkStatus,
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
    const calls = worker(() => Response.json({ url: `https://t.me/SkateAlertsBot?start=${TOKEN}`, expiresAt: 1 }));
    const sign = vi.fn(async (_m: string) => "0xsig");
    const link = await requestTelegramLink(ADDR, 1.15, sign, DOMAIN);
    expect(link).toEqual({ url: `https://t.me/SkateAlertsBot?start=${TOKEN}`, token: TOKEN, expiresAt: 1 });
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
    expect(withLinkStatus(pending, "pending")).toBe(pending);
    const linked = withLinkStatus(pending, "linked", 123);
    expect(linked.telegramLinkedAt).toBe(123);
    expect(linked.telegramThreshold).toBe(1.15);
    expect(linked.telegramPending).toBeUndefined();
    expect(alertsActive(linked, "default")).toBe(true);
    const gone = withLinkStatus(pending, "expired");
    expect(gone.telegramPending).toBeUndefined();
    expect(alertsActive(gone, "default")).toBe(false);
  });

  it("reads the link's status by its token", async () => {
    const calls = worker(() => Response.json({ status: "linked" }));
    expect(await telegramLinkStatus(TOKEN)).toBe("linked");
    expect(calls[0]!.url).toMatch(new RegExp(`/v1/alerts/telegram/link\\?token=${TOKEN}$`));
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
