import { ConnectButton } from "@rainbow-me/rainbowkit";
import { Link, useRouterState } from "@tanstack/react-router";
import { BookOpen, Check, ChevronDown, Compass, Copy, Droplets, Ellipsis, LogOut, SunMoon } from "lucide-react";
import { m } from "motion/react";
import { useEffect, useRef, useState, type Ref } from "react";
import { useDisconnect, useSwitchChain } from "wagmi";
import { openConnect } from "../lib/connect";
import { cn } from "../lib/cn";
import { shortAddr } from "../lib/format";
import { useIntroDone } from "../lib/intro";
import { setViewNetwork, useViewNetwork, type ViewNetwork } from "../lib/network";
import { useNetwork } from "../lib/skate";
import { setTheme, useTheme, type ThemePref } from "../lib/theme";
import { explorerHomeUrl, viewForChain, walletChainPlan } from "../lib/wagmi";
import { AlertsButton } from "./AlertsButton";
import { NetworkSwitch } from "./NetworkSwitch";
import { Logo } from "./brand";
import { introAnimate } from "./intro/engine";
import { useIntroEffect, useIntroMount } from "./intro/hooks";
import { E, fadeIn, rise, T } from "./intro/timeline";
import { buttonClass, IconButton, MenuItem, Popover, Segmented } from "./ui";

const NAV = [
  { label: "Trade", to: "/", match: (p: string) => p === "/" },
  { label: "Earn", to: "/earn", match: (p: string) => p.startsWith("/earn") },
  { label: "Portfolio", to: "/portfolio", match: (p: string) => p.startsWith("/portfolio") },
  { label: "Activity", to: "/activity", match: (p: string) => p.startsWith("/activity") },
] as const;

function NavPill({ id, className, ref, introAt }: { id: string; className?: string; ref?: Ref<HTMLElement>; introAt: number }) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  // First load: the white pill draws in at `introAt` while its label crossfades from grey to black.
  const intro = useIntroMount();
  const done = useIntroDone();
  const crossfade = intro && !done;
  const pill = useRef<HTMLSpanElement>(null);
  const off = useRef<HTMLSpanElement>(null);
  const on = useRef<HTMLSpanElement>(null);
  useIntroEffect(intro, () => [
    introAnimate(pill.current, [{ opacity: 0, transform: "scaleX(0.3) scaleY(0.82)" }, { opacity: 1, transform: "none" }], {
      at: introAt,
      dur: T.navPill.dur,
      ease: E.pop,
    }),
    introAnimate(off.current, [{ opacity: 1 }, { opacity: 0 }], { at: introAt + 40, dur: 260, ease: E.fade }),
    introAnimate(on.current, fadeIn, { at: introAt + 40, dur: 260, ease: E.fade }),
  ]);
  return (
    <nav ref={ref} aria-label="Main" className={className}>
      <ul className="flex items-center gap-0.5 rounded-full border border-line bg-glass p-1 backdrop-blur-md">
        {NAV.map((n) => {
          const active = n.match(path);
          return (
            <li key={n.to}>
              <Link
                to={n.to}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "hit-y relative flex h-9 items-center rounded-full px-4 text-sm font-semibold transition-colors md:px-5",
                  active ? "text-void" : "text-ink-2 hover:text-ink",
                )}
              >
                {active && (
                  <m.span
                    ref={pill}
                    layoutId={`nav-pill-${id}`}
                    className="absolute inset-0 rounded-full bg-ink"
                    transition={{ type: "spring", stiffness: 500, damping: 40 }}
                  />
                )}
                {active && crossfade ? (
                  <span className="relative grid">
                    <span ref={off} className="col-start-1 row-start-1 text-ink-2 opacity-0">
                      {n.label}
                    </span>
                    <span ref={on} className="col-start-1 row-start-1">
                      {n.label}
                    </span>
                  </span>
                ) : (
                  <span className="relative">{n.label}</span>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** A grey-scale gradient that's stable per address. */
export function Avatar({ address, size = 28 }: { address: string; size?: number }) {
  const n = parseInt(address.slice(2, 10), 16) || 0;
  const angle = n % 360;
  const mid = 30 + (n % 40);
  return (
    <span
      aria-hidden
      className="block shrink-0 rounded-full"
      style={{ width: size, height: size, background: `linear-gradient(${angle}deg, #fff, #${mid.toString(16).padStart(2, "0").repeat(3)})` }}
    />
  );
}

const menuRow = "flex items-center gap-3 rounded-[14px] px-3 py-2.5 text-sm font-medium transition-colors hover:bg-raised";

const THEMES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: ThemePref; label: string }[];

/** Faucet, Docs and Appearance: in the wallet menu once connected, behind ••• otherwise. */
function AppMenuItems({ close, explorer }: { close: () => void; explorer?: string | null }) {
  const { pref } = useTheme();
  return (
    <>
      <Link to="/faucet" onClick={close} className={menuRow}>
        <Droplets width={17} height={17} aria-hidden className="text-ink-2" />
        Faucet
      </Link>
      <Link to="/docs" onClick={close} className={menuRow}>
        <BookOpen width={17} height={17} aria-hidden className="text-ink-2" />
        Docs
      </Link>
      {explorer && (
        <a href={explorer} target="_blank" rel="noreferrer noopener" onClick={close} className={menuRow}>
          <Compass width={17} height={17} aria-hidden className="text-ink-2" />
          Explorer
        </a>
      )}
      <div className="my-1 h-px bg-line" />
      <div className="px-1.5 pt-2.5 pb-1.5">
        <p className="flex items-center gap-3 px-1.5 text-sm font-medium">
          <SunMoon width={17} height={17} aria-hidden className="text-ink-2" />
          Appearance
        </p>
        <Segmented label="Appearance" value={pref} options={THEMES} onChange={setTheme} stretch className="mt-2.5 bg-raised p-[3px]" />
      </div>
    </>
  );
}

function LegalLinks({ close }: { close: () => void }) {
  return (
    <p className="flex gap-4 px-3 pt-1.5 pb-2 text-xs font-medium text-ink-3">
      <Link to="/terms" onClick={close} className="hover:text-ink">
        Terms
      </Link>
      <Link to="/privacy" onClick={close} className="hover:text-ink">
        Privacy
      </Link>
    </p>
  );
}

/** The wallet button. Connected, its menu holds everything; until then a ••• menu sits beside Connect. */
function WalletButton() {
  const [open, setOpen] = useState(false);
  const { disconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  const { chainId, status } = useNetwork();
  // The mainnet view is read-only: a wallet on any chain is fine there, and its explorer is mainnet's.
  const plan = walletChainPlan(useViewNetwork(), status.kind, chainId);
  const [copied, setCopied] = useState(false);
  const close = () => setOpen(false);
  return (
    <ConnectButton.Custom>
      {({ account, chain, mounted }) => {
        if (!mounted) return <span className="h-11 w-[158px]" aria-hidden />;
        if (!account || !chain)
          return (
            <>
              <button type="button" onClick={openConnect} className={buttonClass("primary", "md", "h-11 px-4 sm:px-5")}>
                Connect
              </button>
              <MoreMenu />
            </>
          );
        if (plan.switchTo !== null)
          return (
            <>
              <button
                type="button"
                onClick={() => switchChain({ chainId: plan.switchTo as never })}
                className="flex h-11 items-center rounded-full border border-down/30 bg-down/8 px-4 text-sm font-semibold whitespace-nowrap text-down transition-colors hover:bg-down/14"
              >
                Switch network
              </button>
              <MoreMenu />
            </>
          );
        const explorer = explorerHomeUrl(plan.explorerChainId);
        return (
          <div className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={open}
              aria-label={`Wallet ${shortAddr(account.address)}`}
              onClick={() => setOpen(!open)}
              className="flex h-11 items-center gap-2.5 rounded-full bg-chip py-1.5 pr-1.5 pl-1.5 text-sm font-semibold text-ink transition-colors hover:bg-chip-hover sm:pr-3"
            >
              <Avatar address={account.address} />
              {/* Not beside the nav pill on small tablets (md to lg): it doesn't fit there. */}
              <span className="num hidden whitespace-nowrap sm:inline md:hidden lg:inline">{shortAddr(account.address)}</span>
              <ChevronDown
                width={15}
                height={15}
                aria-hidden
                className={cn("hidden text-ink-2 transition-transform duration-200 sm:block", open && "rotate-180")}
              />
            </button>
            <Popover open={open} onClose={close} className="w-[264px]">
              <div className="flex items-center gap-2.5 px-3 py-2.5">
                <Avatar address={account.address} />
                <span className="num min-w-0 flex-1 truncate text-sm font-semibold">{shortAddr(account.address)}</span>
                <button
                  type="button"
                  aria-label={copied ? "Copied" : "Copy address"}
                  onClick={() => {
                    void navigator.clipboard?.writeText(account.address);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                  className="hit pointer-coarse:relative rounded-md p-1 text-ink-2 transition-colors hover:text-ink"
                >
                  {copied ? <Check width={15} height={15} aria-hidden className="text-up" /> : <Copy width={15} height={15} aria-hidden />}
                </button>
              </div>
              <div className="my-1 h-px bg-line" />
              <AppMenuItems close={close} explorer={explorer && `${explorer}/address/${account.address}`} />
              <div className="my-1 h-px bg-line" />
              <MenuItem
                icon={LogOut}
                tone="danger"
                onClick={() => {
                  close();
                  disconnect();
                }}
              >
                Disconnect
              </MenuItem>
              <LegalLinks close={close} />
            </Popover>
          </div>
        );
      }}
    </ConnectButton.Custom>
  );
}

function MoreMenu() {
  const [open, setOpen] = useState(false);
  const { chainId, status } = useNetwork();
  const plan = walletChainPlan(useViewNetwork(), status.kind, chainId);
  const close = () => setOpen(false);
  return (
    <div className="relative">
      <IconButton icon={Ellipsis} label="More" aria-haspopup="menu" aria-expanded={open} active={open} onClick={() => setOpen(!open)} className="size-11" />
      <Popover open={open} onClose={close} className="w-[248px]">
        <AppMenuItems close={close} explorer={explorerHomeUrl(plan.explorerChainId)} />
        <div className="my-1 h-px bg-line" />
        <LegalLinks close={close} />
      </Popover>
    </div>
  );
}

/**
 * When the wallet moves to another chain the app trades on (switched in the wallet itself), the app follows it. Only a
 * change does: a page loading with the wallet elsewhere keeps the network picked here, and offers "Switch network".
 */
function useFollowWalletChain(walletChainId: number | undefined, view: ViewNetwork) {
  const last = useRef(walletChainId);
  useEffect(() => {
    const prev = last.current;
    last.current = walletChainId;
    if (prev === undefined || walletChainId === undefined || prev === walletChainId || view === "mainnet") return;
    const next = viewForChain(walletChainId);
    if (next && next !== view) setViewNetwork(next);
  }, [walletChainId, view]);
}

function useScrolled(threshold = 8) {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > threshold);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, [threshold]);
  return scrolled;
}

export function Header() {
  const { isConnected, status, walletChainId } = useNetwork();
  const view = useViewNetwork();
  useFollowWalletChain(walletChainId, view);
  const scrolled = useScrolled();
  // First load: logo, nav and actions drop in, 50 ms apart.
  const intro = useIntroMount();
  const logo = useRef<HTMLAnchorElement>(null);
  const nav = useRef<HTMLElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  useIntroEffect(intro, () =>
    [logo, nav, actions].map((r, i) => introAnimate(r.current, rise(-8), { at: T.header.start + i * T.header.stagger, dur: T.header.dur })),
  );
  return (
    <header
      className={cn(
        "sticky top-0 z-header border-b transition-[background-color,border-color,backdrop-filter] duration-300",
        scrolled ? "border-line bg-void/70 backdrop-blur-xl" : "border-transparent",
      )}
    >
      <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-2 px-3 sm:h-20 sm:gap-3 sm:px-8 md:grid md:grid-cols-[1fr_auto_1fr]">
        <Link ref={logo} to="/" aria-label="skate9 home" className="justify-self-start rounded-md">
          {/* The narrowest phones (320 px) keep the mark only, so every control still fits. */}
          <Logo wordClassName="max-[359px]:hidden" />
        </Link>
        <NavPill ref={nav} id="top" className="hidden md:block" introAt={T.navPill.start} />
        <div ref={actions} className="flex items-center justify-self-end gap-1 sm:gap-2">
          {/* On the wrong network the header is just "Switch network" and •••, so it fits a phone. */}
          <NetworkSwitch />
          {/* Liquidation alerts watch the wallet on both testnets; the mainnet view holds no positions. */}
          {isConnected && view !== "mainnet" && status.kind !== "unsupported" && <AlertsButton />}
          <WalletButton />
        </div>
      </div>
    </header>
  );
}

/** Thumb-reachable navigation on phones: the same pill, floating at the bottom. */
export function MobileTabBar() {
  // First load: rises from the bottom edge.
  const intro = useIntroMount();
  const bar = useRef<HTMLDivElement>(null);
  useIntroEffect(intro, () => [introAnimate(bar.current, rise(16), { at: T.tabbar.start, dur: T.tabbar.dur })]);
  return (
    <div
      ref={bar}
      data-tabbar
      // Only the pill takes taps: the strip around it is see-through, so it mustn't swallow them either.
      className="pointer-events-none fixed inset-x-0 bottom-0 z-tabbar flex justify-center md:hidden"
      style={{ paddingBottom: "max(16px, env(safe-area-inset-bottom))" }}
    >
      <NavPill
        id="bottom"
        className="pointer-events-auto rounded-full bg-tabbar shadow-tabbar"
        introAt={T.navPill.start + T.navPill.tabbar}
      />
    </div>
  );
}
