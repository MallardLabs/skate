import { ConnectButton } from "@rainbow-me/rainbowkit";
import { Link, useRouterState } from "@tanstack/react-router";
import type { ComponentType, SVGProps } from "react";
import { cn } from "../lib/cn";
import { useNetwork } from "../lib/skate";
import { setTheme, useTheme } from "../lib/theme";
import { chainName } from "../lib/wagmi";
import { ActivityIcon, CompareIcon, FaucetIcon, MarketsIcon, MoonIcon, MultiplyIcon, PositionsIcon, SunIcon } from "./icons";

type NavItem = {
  label: string;
  to: string;
  params?: Record<string, string>;
  match: (path: string) => boolean;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
};

const NAV: NavItem[] = [
  { label: "Markets", to: "/", match: (p) => p === "/", icon: MarketsIcon },
  { label: "Multiply", to: "/multiply/$symbol", params: { symbol: "NVDA" }, match: (p) => p.startsWith("/multiply"), icon: MultiplyIcon },
  { label: "Positions", to: "/positions", match: (p) => p.startsWith("/positions"), icon: PositionsIcon },
  { label: "Activity", to: "/activity", match: (p) => p.startsWith("/activity"), icon: ActivityIcon },
  { label: "Compare", to: "/compare", match: (p) => p.startsWith("/compare"), icon: CompareIcon },
  { label: "Faucet", to: "/faucet", match: (p) => p.startsWith("/faucet"), icon: FaucetIcon },
];

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("relative inline-flex flex-col leading-none", className)}>
      <span className="display text-[26px] text-ink">skate</span>
      {/* the blade */}
      <span aria-hidden className="mt-1 h-[3px] w-[calc(100%+6px)] -translate-x-0.5 rounded-full bg-blue" />
    </span>
  );
}

function ThemeToggle() {
  const theme = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      onClick={() => setTheme(next)}
      aria-label={`Switch to ${next} theme`}
      className="flex size-10 items-center justify-center rounded-control text-ink-2 hover:bg-sunk hover:text-ink"
    >
      {theme === "dark" ? <SunIcon /> : <MoonIcon />}
    </button>
  );
}

function NetworkBadge() {
  const { chainId, status } = useNetwork();
  const label = status.kind === "unsupported" ? "Wrong network" : chainId === 31337 ? "Anvil" : "Testnet";
  return (
    <span
      title={status.kind === "unsupported" ? "Wallet is on an unsupported network" : chainName(chainId)}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium",
        status.kind === "unsupported" ? "border-red/50 bg-red-wash text-red" : "border-line text-ink-2",
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", status.kind === "unsupported" ? "bg-red" : "bg-amber")} />
      {label}
      <span className="sr-only">, {chainName(chainId)}</span>
    </span>
  );
}

export function Header() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (
    <header className="sticky top-0 z-header border-b border-line bg-ice/90 backdrop-blur-md supports-[backdrop-filter]:bg-ice/80">
      <div className="mx-auto flex h-16 max-w-[1200px] items-center gap-4 px-4 sm:px-6">
        <Link to="/" aria-label="Skate home" className="shrink-0 rounded-md">
          <Wordmark />
        </Link>
        <nav aria-label="Main" className="ml-4 hidden md:block">
          <ul className="flex items-center gap-1">
            {NAV.map((n) => {
              const active = n.match(path);
              return (
                <li key={n.label}>
                  <Link
                    to={n.to}
                    params={n.params as never}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "relative flex h-10 items-center rounded-control px-3 text-sm font-medium",
                      active ? "text-ink" : "text-ink-2 hover:text-ink",
                    )}
                  >
                    {n.label}
                    {active && <span aria-hidden className="absolute inset-x-3 -bottom-[13px] h-[3px] rounded-full bg-blue" />}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
          <NetworkBadge />
          <ThemeToggle />
          <ConnectButton
            showBalance={false}
            chainStatus="none"
            accountStatus={{ smallScreen: "avatar", largeScreen: "full" }}
            label="Connect"
          />
        </div>
      </div>
    </header>
  );
}

/** Thumb-reachable navigation on phones. */
export function TabBar() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-tabbar border-t border-line bg-sheet/95 backdrop-blur-md md:hidden"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      <ul className="mx-auto grid max-w-md grid-cols-6">
        {NAV.map((n) => {
          const active = n.match(path);
          const Icon = n.icon;
          return (
            <li key={n.label}>
              <Link
                to={n.to}
                params={n.params as never}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-15 flex-col items-center justify-center gap-1 text-[11px] font-medium",
                  active ? "text-blue" : "text-ink-3",
                )}
              >
                <Icon width={20} height={20} />
                {n.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export function Footer() {
  return (
    <footer className="mt-20 border-t border-line">
      <div className="mx-auto flex max-w-[1200px] flex-col gap-4 px-4 py-8 text-sm text-ink-3 sm:px-6 md:flex-row md:items-start md:justify-between">
        <div className="max-w-[60ch]">
          <Wordmark className="scale-90 origin-left" />
          <p className="mt-3 text-pretty">
            Testnet prototype: mock tokens and oracle-priced swaps. Built on Morpho Blue and Bundler3. Nothing here is
            financial advice, and leverage can lose more than you expect.
          </p>
        </div>
        <ul className="flex flex-wrap gap-x-5 gap-y-2">
          <li>
            <a className="hover:text-ink" href="https://docs.morpho.org/" target="_blank" rel="noreferrer">
              Morpho docs
            </a>
          </li>
          <li>
            <a className="hover:text-ink" href="https://docs.morpho.org/build/borrow/concepts/bundlers" target="_blank" rel="noreferrer">
              Bundler3
            </a>
          </li>
          <li>
            <a className="hover:text-ink" href="https://explorer.testnet.chain.robinhood.com" target="_blank" rel="noreferrer">
              Testnet explorer
            </a>
          </li>
          <li>
            <Link className="hover:text-ink" to="/faucet">
              Testnet faucet
            </Link>
          </li>
        </ul>
      </div>
    </footer>
  );
}
