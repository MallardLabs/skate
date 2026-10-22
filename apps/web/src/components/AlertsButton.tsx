import { Bell, Monitor, Send } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  alertsActive,
  alertsErrorText,
  notificationPermission,
  requestNotificationPermission,
  requestTelegramLink,
  setTelegramThreshold,
  THRESHOLDS,
  unlinkTelegram,
  useAlertSettings,
  useAlertsConfig,
  useLiquidationWatcher,
  useTelegramLinkStatus,
  withLink,
  withLinkStatus,
  withUnlinked,
  type AlertSettings,
  type Threshold,
  yieldThreshold,
} from "../lib/alerts";
import { useConfig } from "wagmi";
import { signMessage } from "wagmi/actions";
import { cn } from "../lib/cn";
import { friendlyError } from "../lib/errors";
import { useNetwork } from "../lib/skate";
import { IconButton, Popover, Segmented, Skeleton, Spinner, Toggle } from "./ui";

type Permission = ReturnType<typeof notificationPermission>;

/** The wallet said no to the signature. */
const declined = (e: unknown) => friendlyError(e).startsWith("Declined");

/** Liquidation alerts bell for the header: settings popover, plus the browser-notification watcher. */
export function AlertsButton() {
  const { address } = useNetwork();
  const [open, setOpen] = useState(false);
  const [settings, update] = useAlertSettings(address);
  const [permission, setPermission] = useState<Permission>(notificationPermission);
  const on = alertsActive(settings, permission);
  const close = useCallback(() => setOpen(false), []);

  // Telegram is on only once the worker says a chat pressed Start on the link (or off once the link is gone).
  const pending = settings.telegramPending;
  const linkStatus = useTelegramLinkStatus(pending);
  useEffect(() => {
    if (!pending) return;
    const status = pending.expiresAt <= Date.now() ? "expired" : linkStatus.data;
    if (status === "linked" || status === "expired") update((s) => withLinkStatus(s, status));
  }, [pending, linkStatus.data, update]);

  return (
    <div className="relative">
      <IconButton
        icon={Bell}
        label={on ? "Liquidation alerts (on)" : "Liquidation alerts"}
        aria-haspopup="dialog"
        aria-expanded={open}
        active={open}
        onClick={() => {
          // Permission can change in site settings while the app is open.
          setPermission(notificationPermission());
          setOpen(!open);
        }}
        className="size-11"
      />
      {on && <span aria-hidden className="pointer-events-none absolute top-[11px] right-[12px] size-2 rounded-full bg-ink ring-2 ring-void" />}
      <Popover
        open={open}
        onClose={close}
        className="w-[340px] p-4 max-sm:fixed max-sm:inset-x-3 max-sm:top-[72px] max-sm:w-auto"
      >
        <AlertsPanel address={address} settings={settings} update={update} permission={permission} setPermission={setPermission} />
      </Popover>
      {address && settings.enabled && settings.browser && permission === "granted" && (
        <Watcher address={address} threshold={settings.threshold} />
      )}
    </div>
  );
}

/** Mounted only while browser alerts are on, so positions aren't polled for nothing. */
function Watcher({ address, threshold }: { address: string; threshold: Threshold }) {
  useLiquidationWatcher(address, threshold);
  return null;
}

function AlertsPanel({
  address,
  settings,
  update,
  permission,
  setPermission,
}: {
  address: string | undefined;
  settings: AlertSettings;
  update: (p: Partial<AlertSettings> | ((s: AlertSettings) => AlertSettings)) => void;
  permission: Permission;
  setPermission: (p: Permission) => void;
}) {
  const config = useAlertsConfig(true);
  const wagmiConfig = useConfig();
  const [linking, setLinking] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);
  const sign = (message: string) => signMessage(wagmiConfig, { message });
  const telegramOn = settings.telegramLinkedAt !== undefined || settings.telegramPending !== undefined;

  /** Runs a signed Telegram request, showing the wallet's or the worker's refusal under Telegram. False if it failed. */
  const signed = async (run: () => Promise<void>): Promise<boolean> => {
    if (!address || linking) return false;
    setTgError(null);
    setLinking(true);
    try {
      await run();
      return true;
    } catch (e) {
      console.warn("[skate9] telegram alerts request failed", e);
      setTgError(declined(e) ? "Declined in wallet." : alertsErrorText(e));
      return false;
    } finally {
      setLinking(false);
    }
  };

  const askBrowser = async () => {
    let p = notificationPermission();
    if (p === "default") p = await requestNotificationPermission();
    setPermission(p);
    return p === "granted";
  };

  const setEnabled = async (v: boolean) => {
    // Off reaches the worker too: it stops every chat's Telegram alerts for this wallet (signed). Where the worker
    // has no Telegram at all, there is nothing to stop.
    if (!v && telegramOn && config.data?.telegram !== false) {
      if (!(await signed(() => unlinkTelegram(address!, sign)))) return;
      update((s) => ({ ...withUnlinked(s), enabled: false }));
      return;
    }
    update((s) => ({ ...(v ? s : withUnlinked(s)), enabled: v }));
    // First switch-on: turn on this browser too, while we still have the click to ask with.
    if (v && !settings.browser && !settings.telegramLinkedAt && permission !== "unsupported" && permission !== "denied") {
      if (await askBrowser()) update({ browser: true });
    }
  };

  const setBrowser = async (v: boolean) => {
    if (!v) return update({ browser: false });
    if (await askBrowser()) update({ browser: true });
  };

  const connectTelegram = async () => {
    if (!address || linking) return;
    // Open the tab inside the click so popup blockers allow it, then point it at the link.
    const tab = window.open("", "_blank");
    const threshold = settings.threshold;
    const ok = await signed(async () => {
      const link = await requestTelegramLink(address, threshold, sign);
      if (tab) {
        tab.opener = null;
        tab.location.href = link.url;
      } else window.open(link.url, "_blank", "noopener,noreferrer");
      update((s) => withLink(s, link, threshold));
    });
    if (!ok) tab?.close();
  };

  const turnOffTelegram = () => signed(async () => {
    await unlinkTelegram(address!, sign);
    update(withUnlinked);
  });

  const updateTelegramLevel = () => signed(async () => {
    const threshold = settings.threshold;
    await setTelegramThreshold(address!, threshold, sign);
    update({ telegramThreshold: threshold });
  });

  const browserOn = settings.browser && permission === "granted";
  const browserHint =
    permission === "unsupported"
      ? "Not supported in this browser"
      : permission === "denied"
        ? "Blocked. Allow it in site settings."
        : "While skate9 is open";

  const linked = settings.telegramLinkedAt !== undefined;
  const tt = settings.telegramThreshold;
  const stale = linked && tt !== undefined && tt !== settings.threshold;
  const tgHint = tgError
    ? tgError
    : settings.telegramPending
      ? "Press Start in Telegram to finish."
      : stale
        ? `Still at ${tt!.toFixed(2)}.`
        : linked && tt !== undefined
          ? `Below ${tt.toFixed(2)}`
          : config.data?.botUsername
            ? `@${config.data.botUsername}`
            : null;
  const tgAction = !linked
    ? { label: "Connect", run: connectTelegram }
    : stale
      ? { label: "Update", run: updateTelegramLevel }
      : { label: "Turn off", run: turnOffTelegram };
  const tgAvailable = config.data?.telegram === true;

  return (
    <div role="group" aria-labelledby="alerts-title">
      <div className="flex items-center justify-between gap-3">
        <h2 id="alerts-title" className="text-[15px] font-semibold">
          Liquidation alerts
        </h2>
        <Toggle checked={settings.enabled} onChange={(v) => void setEnabled(v)} label="Liquidation alerts" />
      </div>

      <fieldset disabled={!settings.enabled} className={cn("mt-3.5 transition-opacity", !settings.enabled && "opacity-45")}>
        <legend className="text-[13px] font-medium text-ink-2">Alert me when health drops below</legend>
        <Segmented<Threshold>
          label="Health threshold"
          value={settings.threshold}
          onChange={(t) => update({ threshold: t })}
          options={THRESHOLDS.map((t) => ({ value: t, label: t.toFixed(2) }))}
          stretch
          className="mt-3.5 border-transparent bg-raised"
        />
        <p className="mt-2 text-xs text-ink-3">Earn loops: below {yieldThreshold(settings.threshold).toFixed(2)}. Always before trims start.</p>

        <div className="my-3.5 h-px bg-line" />

        <div className="flex items-center gap-2.5">
          <Monitor width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">This browser</p>
            <p className="truncate text-xs text-ink-3">{browserHint}</p>
          </div>
          {permission !== "unsupported" && (
            <Toggle checked={browserOn} onChange={(v) => void setBrowser(v)} label="Alerts in this browser" />
          )}
        </div>

        <div className="mt-3 flex items-center gap-2.5">
          <Send width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">Telegram</p>
            {tgAvailable && tgHint && (
              <p role={tgError ? "alert" : undefined} className={cn("truncate text-xs", tgError ? "text-down" : "text-ink-3")}>
                {tgHint}
              </p>
            )}
          </div>
          {config.isPending ? (
            <Skeleton className="h-7 w-[74px] rounded-full" />
          ) : tgAvailable ? (
            <button
              type="button"
              onClick={() => void tgAction.run()}
              className="flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-line-strong bg-chip px-3 text-xs font-semibold transition-colors hover:bg-chip-hover"
            >
              {linking && <Spinner className="size-3" />}
              {tgAction.label}
            </button>
          ) : (
            <span className="shrink-0 text-xs font-medium text-ink-3">Not available</span>
          )}
        </div>
      </fieldset>
    </div>
  );
}
