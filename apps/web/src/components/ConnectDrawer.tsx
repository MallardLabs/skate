import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowUpRight, ChevronRight, Copy, ExternalLink, X } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { useAccount, useConnect } from "wagmi";
import { closeConnect, connectError, useConnectOpen, useWalletList, type WalletEntry } from "../lib/connect";
import { cn } from "../lib/cn";
import { useViewNetwork } from "../lib/network";
import { trapTab } from "../lib/focusTrap";
import { lockScroll } from "../lib/scrollLock";
import { viewChainId } from "../lib/wagmi";
import { Mark } from "./brand";
import { Button, IconButton } from "./ui";

type View = { kind: "list" } | { kind: "connecting"; wallet: WalletEntry; error?: string; uri?: string };

function useIsPhone() {
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && matchMedia("(max-width: 639px)").matches);
  useEffect(() => {
    const mq = matchMedia("(max-width: 639px)");
    const on = () => setPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

/** The app's wallet picker: a floating drawer on desktop, a bottom sheet on phones. Opened with openConnect(). */
export function ConnectDrawer() {
  const open = useConnectOpen();
  const phone = useIsPhone();
  const { isConnected } = useAccount();
  const { connectAsync } = useConnect();
  // The mainnet view only reads: connect on whatever chain the wallet is on rather than moving it to testnet.
  const network = useViewNetwork();
  const mainnet = network === "mainnet";
  const [view, setView] = useState<View>({ kind: "list" });
  const attempt = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<Element | null>(null);

  const reset = useCallback(() => {
    attempt.current++;
    setView({ kind: "list" });
  }, []);
  const close = useCallback(() => {
    closeConnect();
    // Let the exit animation play before the list comes back.
    setTimeout(reset, 250);
  }, [reset]);

  // Close once a wallet connects (including from another tab or the wallet itself).
  useEffect(() => {
    if (open && isConnected) close();
  }, [open, isConnected, close]);

  useEffect(() => {
    if (!open) return;
    lastFocus.current = document.activeElement;
    panel.current?.focus();
    const unlock = lockScroll();
    const onKey = (e: KeyboardEvent) => {
      // aria-modal: Tab and Shift+Tab stay in the drawer until it closes.
      if (e.key === "Tab") return trapTab(e, panel.current);
      if (e.key !== "Escape") return;
      if (view.kind === "connecting") reset();
      else close();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      unlock();
      document.removeEventListener("keydown", onKey);
      (lastFocus.current as HTMLElement | null)?.focus?.();
    };
  }, [open, view.kind, close, reset]);

  const connect = async (wallet: WalletEntry) => {
    if (!wallet.installed) {
      if (wallet.downloadUrl) window.open(wallet.downloadUrl, "_blank", "noopener,noreferrer");
      return;
    }
    const run = ++attempt.current;
    setView({ kind: "connecting", wallet });
    try {
      if (wallet.qr) {
        // WalletConnect announces its pairing URI before connect() resolves; show it as our own QR code.
        const provider = (await wallet.connector.getProvider()) as { once?: (e: string, f: (uri: string) => void) => void };
        provider.once?.("display_uri", (uri) => {
          if (attempt.current === run) setView({ kind: "connecting", wallet, uri });
        });
      }
      await connectAsync({ connector: wallet.connector, ...(!mainnet && { chainId: viewChainId(network) }) });
    } catch (e) {
      if (attempt.current === run) setView({ kind: "connecting", wallet, error: connectError(e) });
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-dialog">
          <m.div
            className="absolute inset-0 bg-scrim backdrop-blur-[6px] light:backdrop-blur-[8px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={close}
            aria-hidden
          />
          <m.div
            ref={panel}
            role="dialog"
            aria-modal="true"
            aria-label="Connect wallet"
            tabIndex={-1}
            initial={phone ? { y: "100%" } : { x: "calc(100% + 24px)" }}
            animate={phone ? { y: 0 } : { x: 0 }}
            exit={phone ? { y: "100%" } : { x: "calc(100% + 24px)" }}
            transition={{ type: "spring", stiffness: 380, damping: 38 }}
            className={cn(
              "absolute flex flex-col overflow-hidden border border-line-strong bg-panel shadow-drawer outline-none",
              phone ? "inset-x-0 bottom-0 max-h-[85dvh] rounded-t-card border-b-0" : "top-3 right-3 bottom-3 w-[400px] rounded-card",
            )}
            style={phone ? { paddingBottom: "env(safe-area-inset-bottom)" } : undefined}
          >
            {phone && (
              <div aria-hidden className="flex justify-center pt-2.5">
                <span className="h-1 w-10 rounded-full bg-ink/20" />
              </div>
            )}
            <header className="flex items-center justify-between gap-3 py-4 pr-4 pl-6">
              {view.kind === "list" ? (
                <h2 className="text-lg font-semibold">Connect wallet</h2>
              ) : (
                <div className="-ml-2 flex items-center gap-2.5">
                  <IconButton icon={ArrowLeft} label="Back to wallets" onClick={reset} className="size-9 bg-raised" />
                  <h2 className="text-lg font-semibold">{view.wallet.qr ? "WalletConnect" : "Connect wallet"}</h2>
                </div>
              )}
              <IconButton icon={X} label="Close" onClick={close} className="size-9 bg-raised text-ink-2" />
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto">
              <AnimatePresence mode="wait" initial={false}>
                {view.kind === "list" ? (
                  <m.div key="list" initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }}>
                    <WalletList onPick={(w) => void connect(w)} />
                  </m.div>
                ) : (
                  <m.div key="connecting" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} transition={{ duration: 0.18 }}>
                    {view.wallet.qr && !view.error ? (
                      <QrView uri={view.uri} />
                    ) : (
                      <ConnectingView wallet={view.wallet} error={view.error} onBack={reset} onRetry={() => void connect(view.wallet)} />
                    )}
                  </m.div>
                )}
              </AnimatePresence>
            </div>

            <footer className="space-y-2 border-t border-line px-6 pt-4 pb-5 text-xs leading-relaxed text-ink-3">
              <p>
                By connecting your wallet, you agree to skate9's{" "}
                <Link to="/terms" onClick={close} className="font-semibold whitespace-nowrap text-ink underline underline-offset-2 hover:text-ink/80">
                  Terms of Use
                </Link>{" "}
                and{" "}
                <Link to="/privacy" onClick={close} className="font-semibold whitespace-nowrap text-ink underline underline-offset-2 hover:text-ink/80">
                  Privacy Policy
                </Link>
                .
              </p>
              <p>
                Accessing the Morpho Protocol through skate9 is governed by skate9's Terms of Use and{" "}
                <a
                  href="https://morpho.org/disclaimers"
                  target="_blank"
                  rel="noreferrer noopener"
                  className="font-semibold whitespace-nowrap text-ink underline underline-offset-2 hover:text-ink/80"
                >
                  Morpho's Disclaimer
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
                .
              </p>
            </footer>
          </m.div>
        </div>
      )}
    </AnimatePresence>
  );
}

function WalletList({ onPick }: { onPick: (w: WalletEntry) => void }) {
  const { detected, more } = useWalletList();
  let i = 0;
  const group = (label: string, list: WalletEntry[]) =>
    list.length > 0 && (
      <section aria-label={label}>
        <h3 className="px-3 pb-1.5 text-xs font-semibold text-ink-3">{label}</h3>
        <ul className="space-y-0.5">
          {list.map((w) => (
            <m.li key={w.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.03 * i++, duration: 0.2 }}>
              <WalletRow wallet={w} onPick={onPick} />
            </m.li>
          ))}
        </ul>
      </section>
    );
  return (
    <div className="space-y-4 px-3 pt-1 pb-4">
      {group("Detected", detected)}
      {group(detected.length ? "More wallets" : "Wallets", more)}
      {detected.length === 0 && more.length === 0 && <p className="px-3 py-10 text-center text-sm text-ink-2">No wallets found. Install one to continue.</p>}
    </div>
  );
}

function WalletIcon({ wallet, size = 40, className }: { wallet: WalletEntry; size?: number; className?: string }) {
  return wallet.icon ? (
    <img
      src={wallet.icon}
      alt=""
      aria-hidden
      draggable={false}
      decoding="async"
      style={{ width: size, height: size }}
      className={cn("shrink-0 rounded-[12px] bg-raised object-cover", className)}
    />
  ) : (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={cn("flex shrink-0 items-center justify-center rounded-[12px] bg-chip text-sm font-bold text-ink-2", className)}
    >
      {wallet.name.slice(0, 2)}
    </span>
  );
}

function WalletRow({ wallet, onPick }: { wallet: WalletEntry; onPick: (w: WalletEntry) => void }) {
  return (
    <button
      type="button"
      onClick={() => onPick(wallet)}
      className="group flex w-full items-center gap-3.5 rounded-[16px] px-3 py-2.5 text-left transition-colors hover:bg-raised focus-visible:bg-raised"
    >
      <WalletIcon wallet={wallet} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-semibold">{wallet.name}</span>
        {wallet.qr && <span className="block text-xs font-medium text-ink-3">{wallet.name === "WalletConnect" ? "Scan with your phone" : "Scan with the mobile app"}</span>}
      </span>
      {wallet.installed ? (
        <span className="flex items-center gap-1 text-[13px] font-semibold text-ink-2 transition-colors group-hover:text-ink">
          Connect
          <ChevronRight width={14} height={14} aria-hidden className="text-ink-3 transition-[color,transform] group-hover:translate-x-0.5 group-hover:text-ink" />
        </span>
      ) : (
        <span className="flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs font-semibold text-ink-2">
          Get
          <ArrowUpRight width={12} height={12} aria-hidden />
          <span className="sr-only"> (opens in a new tab)</span>
        </span>
      )}
    </button>
  );
}

function ConnectingView({ wallet, error, onBack, onRetry }: { wallet: WalletEntry; error?: string; onBack: () => void; onRetry: () => void }) {
  return (
    <div className="flex min-h-[420px] flex-col items-center justify-center gap-3.5 px-8 pb-10 text-center">
      <div className="relative mb-1 size-28">
        <svg viewBox="0 0 112 112" className="absolute inset-0" aria-hidden>
          <circle cx="56" cy="56" r="54" fill="none" stroke="var(--chip)" strokeWidth="2.5" />
          {error ? (
            <circle cx="56" cy="56" r="54" fill="none" stroke="var(--down)" strokeWidth="2.5" className="[filter:drop-shadow(0_0_6px_var(--down))] light:[filter:none]" />
          ) : (
            <circle
              cx="56"
              cy="56"
              r="54"
              fill="none"
              stroke="var(--ink)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeDasharray="104 236"
              className="origin-center animate-[spin_1.1s_linear_infinite]"
              style={{ filter: "var(--glow-ring)" }}
            />
          )}
        </svg>
        <WalletIcon wallet={wallet} size={64} className="absolute inset-6 rounded-[18px]" />
      </div>
      <h3 className={cn("text-xl font-semibold", error && "text-down")} aria-live="polite">
        {error ? "Couldn't connect" : `Opening ${wallet.name}`}
      </h3>
      <p className="text-sm font-medium text-ink-2">{error ?? "Confirm in the extension."}</p>
      <div className="mt-2.5 flex gap-2">
        {error ? (
          <>
            <Button variant="secondary" onClick={onBack}>
              Back
            </Button>
            <Button onClick={onRetry}>Try again</Button>
          </>
        ) : (
          <Button variant="secondary" onClick={onBack}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

/** WalletConnect pairing QR: rounded dots, rounded finder squares and the skate9 mark in the middle. */
function QrView({ uri }: { uri?: string }) {
  const [copied, setCopied] = useState(false);
  const qr = useMemo(() => (uri ? encode(uri, { ecc: "M", border: 0 }) : null), [uri]);
  const n = qr?.size ?? 25;
  const isFinder = (x: number, y: number) => (x < 7 && y < 7) || (x >= n - 7 && y < 7) || (x < 7 && y >= n - 7);
  const logo = Math.ceil(n * 0.24) | 1;
  const lo = (n - logo) / 2;
  const inLogo = (x: number, y: number) => x >= lo - 0.5 && x < lo + logo + 0.5 && y >= lo - 0.5 && y < lo + logo + 0.5;
  return (
    <div className="flex min-h-[420px] flex-col items-center justify-center gap-4 px-8 pb-10 text-center">
      <div className="relative size-[248px] rounded-[24px] bg-white p-5 light:ring-1 light:ring-line-strong">
        {qr ? (
          <svg viewBox={`0 0 ${n} ${n}`} className="size-full" role="img" aria-label="WalletConnect QR code">
            {qr.data.flatMap((row, y) =>
              row.map((on, x) => (on && !isFinder(x, y) && !inLogo(x, y) ? <circle key={`${x}-${y}`} cx={x + 0.5} cy={y + 0.5} r={0.42} /> : null)),
            )}
            {[
              [0, 0],
              [n - 7, 0],
              [0, n - 7],
            ].map(([x, y]) => (
              <g key={`${x}-${y}`}>
                <rect x={x! + 0.5} y={y! + 0.5} width={6} height={6} rx={1.6} fill="none" stroke="#000" strokeWidth={1} />
                <rect x={x! + 2} y={y! + 2} width={3} height={3} rx={0.9} />
              </g>
            ))}
            <rect x={lo} y={lo} width={logo} height={logo} rx={logo * 0.22} />
          </svg>
        ) : (
          <div className="flex size-full items-center justify-center text-black/40">
            <span className="size-6 animate-spin rounded-full border-2 border-black/15 border-t-black/50" aria-label="Loading QR code" />
          </div>
        )}
        {qr && (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-white" aria-hidden>
            <Mark className="h-[17px]" />
          </span>
        )}
      </div>
      <h3 className="text-lg font-semibold">Scan with your phone</h3>
      <div className="flex gap-2">
        <Button
          variant="secondary"
          size="sm"
          className="h-10 px-4"
          disabled={!uri}
          onClick={() => {
            if (!uri) return;
            void navigator.clipboard?.writeText(uri);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          <Copy width={14} height={14} aria-hidden />
          {copied ? "Copied" : "Copy link"}
        </Button>
        <a
          href={uri ? `wc:${uri.replace(/^wc:/, "")}` : undefined}
          aria-disabled={!uri}
          className={cn("inline-flex h-10 items-center gap-2 rounded-full border border-line bg-raised px-4 text-[13px] font-semibold hover:bg-chip", !uri && "pointer-events-none opacity-50")}
        >
          <ExternalLink width={14} height={14} aria-hidden />
          Open app
        </a>
      </div>
    </div>
  );
}
