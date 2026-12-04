import { Check, Copy, Download, Send, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { renderShareCard, shareFileName, shareText } from "../lib/share";
import { cn } from "../lib/cn";
import { Dialog, Skeleton, Spinner, Toggle } from "./ui";

/** What a shared P&L card shows. */
export interface ShareData {
  symbol: string;
  leverage: number;
  /** Unrealized P&L as a fraction of what was put in (0.159 = +15.9%), or null when unknown. */
  pnlPct: number | null;
  pnlUsd: number | null;
  price: number;
  /** Unix ms of the position's first open, when known. */
  openedAt?: number;
}

type Action = "save" | "copy" | "post";

/** Share sheet for a position's P&L card: live preview, then save, copy or post the PNG. */
export function ShareSheet({ open, onClose, data }: { open: boolean; onClose: () => void; data: ShareData | null }) {
  const [showUsd, setShowUsd] = useState(false);
  const [card, setCard] = useState<{ blob: Blob; url: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);
  const [done, setDone] = useState<{ action: Action; text: string } | null>(null);

  // Callers may pass a fresh object every render; only redraw when the content changes.
  const key = data ? JSON.stringify(data) : "";
  const stable = useMemo(() => (key ? (JSON.parse(key) as ShareData) : null), [key]);
  const canShowUsd = !!stable && stable.pnlPct !== null && stable.pnlUsd !== null;

  // Render on open (and when the toggle flips); keep the old preview until the new one is ready.
  useEffect(() => {
    if (!open || !stable) return;
    let cancelled = false;
    setFailed(false);
    renderShareCard(stable, { showUsd: showUsd && canShowUsd })
      .then((blob) => {
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        setCard((prev) => {
          if (prev) URL.revokeObjectURL(prev.url);
          return { blob, url };
        });
      })
      .catch((e) => {
        console.warn("[skate9] share card failed", e);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, stable, showUsd, canShowUsd]);

  // Drop the image when the sheet closes.
  useEffect(() => {
    if (open) return;
    setCard((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
    setDone(null);
  }, [open]);

  // Move focus into the sheet on open, and back to whatever opened it on close.
  const opener = useRef<Element | null>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) {
      opener.current = document.activeElement;
      closeBtn.current?.focus();
    } else if (opener.current instanceof HTMLElement) {
      opener.current.focus();
      opener.current = null;
    }
  }, [open]);

  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(null), 1800);
    return () => clearTimeout(t);
  }, [done]);

  const name = stable ? shareFileName(stable) : "skate9.png";
  const text = stable ? shareText(stable) : "skate9";

  const save = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const run = async (action: Action) => {
    if (!card || busy) return;
    setBusy(action);
    try {
      if (action === "save") {
        save(card.blob);
        setDone({ action, text: "Saved" });
      } else if (action === "copy") {
        if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
          try {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": card.blob })]);
            setDone({ action, text: "Copied" });
            return;
          } catch {
            /* fall through to a download */
          }
        }
        save(card.blob);
        setDone({ action, text: "Saved instead" });
      } else {
        const file = new File([card.blob], name, { type: "image/png" });
        if (navigator.canShare?.({ files: [file] })) {
          try {
            await navigator.share({ files: [file], text });
          } catch (e) {
            if ((e as DOMException)?.name !== "AbortError") throw e;
          }
          return;
        }
        const intent = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(location.origin)}`;
        window.open(intent, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      console.warn("[skate9] share action failed", e);
      setDone({ action, text: "Didn't work" });
    } finally {
      setBusy(null);
    }
  };

  const label = (action: Action, idle: string) => (done?.action === action ? done.text : idle);

  return (
    <Dialog open={open} onClose={onClose} label="Share" className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">Share</h2>
        <button
          ref={closeBtn}
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="hit pointer-coarse:relative flex size-8 items-center justify-center rounded-full bg-raised text-ink-2 transition-colors hover:bg-chip hover:text-ink"
        >
          <X width={16} height={16} aria-hidden />
        </button>
      </div>

      <div className="relative aspect-[1200/630] w-full overflow-hidden rounded-2xl border border-line bg-void">
        {card ? (
          <img
            src={card.url}
            alt={stable ? `Card: ${text}` : ""}
            draggable={false}
            className="absolute inset-0 size-full object-cover"
          />
        ) : failed ? (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-ink-2">Couldn't draw the card.</p>
        ) : (
          <Skeleton className="absolute inset-0 size-full rounded-none" />
        )}
      </div>

      {canShowUsd && (
        <div className="flex items-center justify-between px-0.5">
          <span className="text-sm font-medium text-ink-2">Show dollar amounts</span>
          <Toggle checked={showUsd} onChange={setShowUsd} label="Show dollar amounts" />
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        <ShareButton icon={done?.action === "save" ? Check : Download} busy={busy === "save"} disabled={!card} onClick={() => void run("save")}>
          {label("save", "Save")}
        </ShareButton>
        <ShareButton icon={done?.action === "copy" ? Check : Copy} busy={busy === "copy"} disabled={!card} onClick={() => void run("copy")}>
          {label("copy", "Copy")}
        </ShareButton>
        <ShareButton icon={Send} primary busy={busy === "post"} disabled={!card} onClick={() => void run("post")}>
          {label("post", "Post")}
        </ShareButton>
      </div>
      <p aria-live="polite" className="sr-only">
        {done?.text ?? ""}
      </p>
    </Dialog>
  );
}

function ShareButton({
  icon: Icon,
  primary,
  busy,
  disabled,
  onClick,
  children,
}: {
  icon: typeof Send;
  primary?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-12 min-w-0 items-center justify-center gap-2 rounded-full px-3 text-[15px] font-semibold whitespace-nowrap transition-[background-color,transform] duration-150 active:scale-[0.98] disabled:opacity-50",
        primary ? "bg-ink text-void hover:bg-ink/90" : "border border-line bg-raised text-ink hover:bg-chip",
      )}
    >
      {busy ? <Spinner /> : <Icon width={16} height={16} aria-hidden className="shrink-0" />}
      <span className="truncate">{children}</span>
    </button>
  );
}
