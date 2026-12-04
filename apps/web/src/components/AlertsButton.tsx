import { Bell, Monitor, Send } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  alertsActive,
  alertsErrorText,
  notificationPermission,
  requestNotificationPermission,
  requestTelegramLink,
  setTelegramThreshold,
  telegramMaybeOn,
  telegramRow,
  THRESHOLDS,
  turnAlertsOff,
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

  // Telegram is on only once the worker says a chat pressed Start, and the link ends only on its answer, however late.
  const pending = settings.telegramPending;
  const { data: status, dataUpdatedAt } = useTelegramLinkStatus(pending);
  const heardPending = useRef<{ token: string; at: number } | null>(null);
  useEffect(() => {
    if (!pending) return;
    if (status === "pending") heardPending.current = { token: pending.token, at: dataUpdatedAt };
    if (status !== "linked" && status !== "expired") return;
    const heard = heardPending.current;
    const lastPendingAt = heard?.token === pending.token ? heard.at : undefined;
    update((s) => withLinkStatus(s, pending.token, status, { lastPendingAt }));
  }, [pending, status, dataUpdatedAt, update]);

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
  // Signed for the chain in view; the worker watches the wallet on every chain it covers.
  const { chainId } = useNetwork();
  const [linking, setLinking] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);
  const sign = (message: string) => signMessage(wagmiConfig, { message });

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

  const turnOffTelegram = () =>
    signed(async () => {
      await unlinkTelegram(address!, sign, undefined, chainId);
      update(withUnlinked);
    });

  const setEnabled = async (v: boolean) => {
    // Off reaches the worker too: it stops every chat's Telegram alerts for this wallet (signed). If that fails,
    // Telegram stays on, with its error and a Turn off under the switch.
    if (!v) return turnAlertsOff(settings, config.data?.telegram, update, turnOffTelegram);
    update({ enabled: true });
    // First switch-on: turn on this browser too, while we still have the click to ask with.
    if (!settings.browser && !settings.telegramLinkedAt && permission !== "unsupported" && permission !== "denied") {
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
      const link = await requestTelegramLink(address, threshold, sign, undefined, chainId);
      if (tab) {
        tab.opener = null;
        tab.location.href = link.url;
      } else window.open(link.url, "_blank", "noopener,noreferrer");
      update((s) => withLink(s, link, threshold));
    });
    if (!ok) tab?.close();
  };

  const updateTelegramLevel = () => signed(async () => {
    const threshold = settings.threshold;
    await setTelegramThreshold(address!, threshold, sign, undefined, chainId);
    update({ telegramThreshold: threshold });
  });

  const browserOn = settings.browser && permission === "granted";
  const browserHint =
    permission === "unsupported"
      ? "Not supported in this browser"
      : permission === "denied"
        ? "Blocked. Allow it in site settings."
        : "While skate9 is open";

  // Off while Telegram may still send alerts (its unlink failed): the stop and its error sit under the switch.
  const stillOn = !settings.enabled && telegramMaybeOn(settings);
  const tgShownError = stillOn ? null : tgError;
  const tg = telegramRow(settings, {
    available: config.data?.telegram,
    botUsername: config.data?.botUsername,
    error: tgShownError,
  });
  const tgAction =
    tg.action &&
    {
      connect: { label: "Connect", run: connectTelegram },
      update: { label: "Update", run: updateTelegramLevel },
      off: { label: "Turn off", run: turnOffTelegram },
    }[tg.action];

  return (
    <div role="group" aria-labelledby="alerts-title">
      <div className="flex items-center justify-between gap-3">
        <h2 id="alerts-title" className="text-[15px] font-semibold">
          Liquidation alerts
        </h2>
        <Toggle checked={settings.enabled} onChange={(v) => void setEnabled(v)} label="Liquidation alerts" />
      </div>
      {stillOn && (
        <TelegramStillOn
          confirmed={settings.telegramLinkedAt !== undefined}
          error={tgError}
          busy={linking}
          onTurnOff={() => void turnOffTelegram()}
        />
      )}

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
            {tg.hint && (
              <p role={tgShownError ? "alert" : undefined} className={cn("truncate text-xs", tgShownError ? "text-down" : "text-ink-3")}>
                {tg.hint}
              </p>
            )}
          </div>
          {config.isPending ? (
            <Skeleton className="h-7 w-[74px] rounded-full" />
          ) : tgAction ? (
            <ChipButton busy={linking} onClick={() => void tgAction.run()}>
              {tgAction.label}
            </ChipButton>
          ) : (
            <span className="shrink-0 text-xs font-medium text-ink-3">Not available</span>
          )}
        </div>
      </fieldset>
    </div>
  );
}

/** Under the main switch once it's off while Telegram may still send alerts: why the stop failed, and a retry. */
export function TelegramStillOn({
  confirmed,
  error,
  busy,
  onTurnOff,
}: {
  confirmed: boolean;
  error: string | null;
  busy: boolean;
  onTurnOff: () => void;
}) {
  return (
    <div className="mt-3 flex items-center gap-2.5">
      <Send width={16} height={16} aria-hidden className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{confirmed ? "Telegram still on" : "Telegram may be on"}</p>
        {error && (
          <p role="alert" className="truncate text-xs text-down">
            {error}
          </p>
        )}
      </div>
      <ChipButton busy={busy} onClick={onTurnOff}>
        Turn off
      </ChipButton>
    </div>
  );
}

function ChipButton({ busy, onClick, children }: { busy: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="hit-y pointer-coarse:relative flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-line-strong bg-chip px-3 text-xs font-semibold transition-colors hover:bg-chip-hover"
    >
      {busy && <Spinner className="size-3" />}
      {children}
    </button>
  );
}
