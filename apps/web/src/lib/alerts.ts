import { accountAbi, morphoAbi, positionMetrics, type MarketSnapshot } from "@skate/sdk";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { getAddress, type Address, type PublicClient } from "viem";
import { tokenIconUrl } from "../components/ui";
import { FUNDING_API_URL } from "./env";
import { hasPosition, isYieldMarket, useNetwork, usePositions, useSkateClient, type PositionView } from "./skate";

/**
 * Health factors the user can pick. Liquidation happens below 1.00. They apply to longs; loops use YIELD_THRESHOLDS, and
 * any position trims can reach alerts before they start (thresholdFor).
 */
export const THRESHOLDS = [1.25, 1.15, 1.05] as const;
export type Threshold = (typeof THRESHOLDS)[number];

/**
 * The same three levels for yield loops (Earn), matched by position. A loop is priced at its issuer's exchange rate,
 * so its health only drifts with interest or a write-down of that rate: it sits near 1.00 by design (1.14 at 5×), and
 * a long's level would alert the moment it opens. The worker's Telegram alerts use the same table.
 */
export const YIELD_THRESHOLDS = [1.04, 1.02, 1.01] as const;

/** The loop level matching a long's level: 1.15 → 1.02. */
export const yieldThreshold = (level: Threshold) => YIELD_THRESHOLDS[THRESHOLDS.indexOf(level)] ?? level;

/**
 * How far above the trim line (the health where trims start, lltv / preLltv) an alert sits at least, so it leaves time
 * to act before the first trim: Earn's levels and MSTR's lowest sit inside the band. Same as the worker's
 * TRIM_ALERT_MARGIN (apps/worker/src/alerts/config.ts).
 */
export const TRIM_ALERT_MARGIN = 0.02;

/** Health where a market's trims start (Morpho's LLTV over the trim contract's preLltv), or null without trims. */
export const trimLine = (snap: Pick<MarketSnapshot, "market" | "trims">): number | null =>
  snap.trims ? Number(snap.market.params.lltv) / Number(snap.trims.preLltv) : null;

/**
 * The user's level as it applies to one position: a yield loop gets the matching yield level, and a position trims can
 * reach (`trimsAt`) never less than TRIM_ALERT_MARGIN above where they start.
 */
export function thresholdFor(level: Threshold, symbol: string, trimsAt?: number): number {
  const base = isYieldMarket(symbol) ? yieldThreshold(level) : level;
  return trimsAt === undefined ? base : Math.max(base, trimsAt + TRIM_ALERT_MARGIN);
}

/** The notification's text: where trims start when they can act on the position, else where liquidation does. */
export const alertBody = (threshold: number, trimsAt?: number) =>
  `Below your ${threshold.toFixed(2)} alert. ${trimsAt === undefined ? "Liquidation starts below 1.00." : `Trims start at ${trimsAt.toFixed(2)}.`}`;

/**
 * Markets (by id) where trims can act on the position: held by a skate9 account, on a market with trims, the trim
 * contract authorized on Morpho and not switched off, as the trimmer checks. A read that fails counts as yes, so an
 * alert comes early rather than late (the worker does the same).
 */
export async function readTrimmable(client: PublicClient, morpho: Address, views: PositionView[]): Promise<Set<string>> {
  const out = new Set<string>();
  await Promise.all(
    views.map(async ({ market, snap, holder }) => {
      if (holder.kind !== "account" || !snap.trims) return;
      const [authorized, off] = await Promise.allSettled([
        client.readContract({ address: morpho, abi: morphoAbi, functionName: "isAuthorized", args: [holder.address, snap.trims.address] }),
        // trimsOff has one selector on every account version from v7.1.
        client.readContract({ address: holder.address, abi: accountAbi, functionName: "trimsOff", args: [market.id] }),
      ]);
      if (authorized.status === "fulfilled" && !authorized.value) return;
      if (off.status === "fulfilled" && off.value) return;
      out.add(market.id);
    }),
  );
  return out;
}

export interface AlertSettings {
  enabled: boolean;
  threshold: Threshold;
  /** Browser notifications while the app is open. */
  browser: boolean;
  /** When a Telegram link was last opened, and the threshold sent with it (the worker keeps its own copy). */
  telegramLinkedAt?: number;
  telegramThreshold?: number;
}

const DEFAULTS: AlertSettings = { enabled: false, threshold: 1.15, browser: false };
/** Health must climb this far back above the threshold before the same market can alert again. */
const RECOVERY = 0.02;

const settingsKey = (address: string) => `skate9.alerts.${address.toLowerCase()}`;
const crossedKey = (address: string) => `skate9.alerts.crossed.${address.toLowerCase()}`;

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeRaw(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: settings last for the session only */
  }
}

/* ---------- Settings store (localStorage, per address) ---------- */

const listeners = new Set<() => void>();
const cache = new Map<string, { raw: string | null; value: AlertSettings }>();

function sanitize(v: unknown): AlertSettings {
  const o = (v && typeof v === "object" ? v : {}) as Partial<AlertSettings>;
  return {
    enabled: o.enabled === true,
    threshold: THRESHOLDS.includes(o.threshold as Threshold) ? (o.threshold as Threshold) : DEFAULTS.threshold,
    browser: o.browser === true,
    ...(typeof o.telegramLinkedAt === "number" && { telegramLinkedAt: o.telegramLinkedAt }),
    ...(typeof o.telegramThreshold === "number" && { telegramThreshold: o.telegramThreshold }),
  };
}

export function readAlertSettings(address: string | undefined): AlertSettings {
  if (!address) return DEFAULTS;
  const key = settingsKey(address);
  const raw = readRaw(key);
  const hit = cache.get(key);
  if (hit && hit.raw === raw) return hit.value;
  let value = DEFAULTS;
  if (raw) {
    try {
      value = sanitize(JSON.parse(raw));
    } catch {
      /* corrupt entry: defaults */
    }
  }
  cache.set(key, { raw, value });
  return value;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => e.key?.startsWith("skate9.alerts.") && cb();
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

/** The connected address's alert settings, and a patcher that persists them. */
export function useAlertSettings(address: string | undefined) {
  const settings = useSyncExternalStore(
    subscribe,
    () => readAlertSettings(address),
    () => DEFAULTS,
  );
  const update = useCallback(
    (patch: Partial<AlertSettings>) => {
      if (!address) return;
      writeRaw(settingsKey(address), JSON.stringify({ ...readAlertSettings(address), ...patch }));
      listeners.forEach((l) => l());
    },
    [address],
  );
  return [settings, update] as const;
}

/** Whether alerts will actually reach the user on some channel. */
export const alertsActive = (s: AlertSettings, permission: NotificationPermission | "unsupported") =>
  s.enabled && ((s.browser && permission === "granted") || !!s.telegramLinkedAt);

/* ---------- Browser notifications ---------- */

export const notificationPermission = (): NotificationPermission | "unsupported" =>
  typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported";

export async function requestNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  if (notificationPermission() === "unsupported") return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

function notify(title: string, body: string, tag: string, symbol: string) {
  try {
    const n = new Notification(title, { body, tag, icon: tokenIconUrl(symbol) ?? "/favicon.svg" });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch (e) {
    // Some mobile browsers only allow notifications from a service worker.
    console.warn("[skate9] notification failed", e);
  }
}

/**
 * Watches the connected wallet's positions (polled by usePositions) and fires one browser notification per downward
 * crossing of the threshold. A market stays "crossed" in localStorage until health recovers, so reloads don't repeat it.
 * Mount it only while browser alerts are on: it keeps the position queries polling.
 */
export function useLiquidationWatcher(address: string | undefined, level: Threshold) {
  const positions = usePositions();
  const trimmable = useTrimmable(positions.data);
  useEffect(() => {
    if (!address || !positions.data || !trimmable.data || notificationPermission() !== "granted") return;
    let crossed: Record<string, true> = {};
    try {
      crossed = JSON.parse(readRaw(crossedKey(address)) ?? "{}") as Record<string, true>;
    } catch {
      /* start fresh */
    }
    let changed = false;
    for (const { market, snap, position } of positions.data) {
      const id = market.id;
      if (!hasPosition(position) || position.debt === 0n) {
        if (crossed[id]) {
          delete crossed[id];
          changed = true;
        }
        continue;
      }
      const m = positionMetrics(market, position, snap.oraclePrice);
      const health = m.healthFactor;
      const trimsAt = trimmable.data.has(id) ? (trimLine(snap) ?? undefined) : undefined;
      const threshold = thresholdFor(level, market.symbol, trimsAt);
      if (health < threshold) {
        if (crossed[id]) continue;
        crossed[id] = true;
        changed = true;
        const lev = Number.isFinite(m.leverage) ? ` ${m.leverage.toFixed(1)}×` : "";
        notify(
          `${market.symbol}${lev} ${isYieldMarket(market.symbol) ? "loop" : "long"}: health ${health.toFixed(2)}`,
          alertBody(threshold, trimsAt),
          `skate9-liq-${id}`,
          market.symbol,
        );
      } else if (health >= threshold + RECOVERY && crossed[id]) {
        delete crossed[id];
        changed = true;
      }
    }
    if (changed) writeRaw(crossedKey(address), JSON.stringify(crossed));
  }, [address, positions.data, trimmable.data, level]);
}

/** readTrimmable for the open positions with debt, refreshed every few minutes (authorizations rarely change). */
function useTrimmable(views: PositionView[] | undefined) {
  const { chainId, deployment } = useNetwork();
  const client = useSkateClient(chainId);
  const open = (views ?? []).filter((v) => hasPosition(v.position) && v.position.debt > 0n);
  return useQuery({
    queryKey: ["skate", chainId, "trimmable", open.map((v) => `${v.holder.address}:${v.market.id}`).join(",")],
    enabled: !!views && !!client && !!deployment,
    staleTime: 5 * 60_000,
    queryFn: () => readTrimmable(client!, deployment!.morpho, open),
  });
}

/* ---------- Telegram, via the worker ---------- */

export interface AlertsConfig {
  telegram: boolean;
  botUsername?: string;
}

/** Whether the worker can send Telegram alerts. Fetched once in a while; failure just hides Telegram. */
export function useAlertsConfig(enabled: boolean) {
  return useQuery({
    queryKey: ["alerts-config", FUNDING_API_URL],
    enabled,
    staleTime: 60 * 60_000,
    gcTime: 2 * 60 * 60_000,
    retry: false,
    queryFn: async ({ signal }): Promise<AlertsConfig> => {
      const res = await fetch(`${FUNDING_API_URL}/v1/alerts/config`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as Partial<AlertsConfig> | null;
      return {
        telegram: body?.telegram === true,
        ...(typeof body?.botUsername === "string" && { botUsername: body.botUsername }),
      };
    },
  });
}

/** How long a signed link request stays valid. */
const LINK_SIGNATURE_TTL_S = 10 * 60;

/**
 * The message the wallet signs to ask for Telegram alerts. The worker rebuilds the same text and checks the signature,
 * so only the wallet's owner can link its alerts to a chat. Keep it byte for byte equal to
 * apps/worker/src/alerts/message.ts.
 */
export function alertsLinkMessage(address: string, threshold: number, expires: number): string {
  return `skate9 alerts
address: ${address}
threshold: ${threshold}
expires: ${expires}`;
}

/**
 * Ask the worker for a Telegram link. `sign` signs the message with the connected wallet (personal_sign); a rejection
 * there throws before anything is sent.
 */
export async function requestTelegramLink(
  address: string,
  threshold: number,
  sign: (message: string) => Promise<string>,
): Promise<string> {
  const addr = getAddress(address);
  const expires = Math.floor(Date.now() / 1000) + LINK_SIGNATURE_TTL_S;
  const signature = await sign(alertsLinkMessage(addr, threshold, expires));
  const res = await fetch(`${FUNDING_API_URL}/v1/alerts/telegram/link`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ address: addr, threshold, expires, signature }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { url } = ((await res.json()) ?? {}) as { url?: unknown };
  if (typeof url !== "string") throw new Error("No link in the response");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "tg:") throw new Error("Unexpected link");
  return parsed.href;
}
