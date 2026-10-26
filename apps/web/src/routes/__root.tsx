import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet, type ErrorComponentProps } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { SpaceBackground } from "../components/brand";
import { ConnectDrawer } from "../components/ConnectDrawer";
import { Header, MobileTabBar } from "../components/Header";
import { introFadeShell, introFadeStage } from "../components/intro/engine";
import { ChunkIsland } from "../components/island/ChunkIsland";
import { Onboarding } from "../components/onboarding/Onboarding";
import { buttonClass } from "../components/ui";
import { isStaleChunkError } from "../lib/staleBuild";
import { useTitle } from "../lib/useTitle";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Root,
  notFoundComponent: NotFound,
  errorComponent: RouteError,
});

function Root() {
  // First load of a session: with reduced motion the whole page fades in (200 ms); otherwise the page content fades in
  // under the header, unless the trade page takes the stage for its own choreography (components/intro/engine.ts).
  const shell = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  useLayoutEffect(() => introFadeShell(shell.current) ?? introFadeStage(main.current), []);
  return (
    <div ref={shell} className="relative isolate flex min-h-dvh flex-col">
      <SpaceBackground />
      <a
        href="#main"
        className="sr-only z-dialog rounded-full bg-ink px-4 py-2 font-semibold text-void focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>
      <Header />
      <main ref={main} id="main" className="mx-auto w-full max-w-[1440px] flex-1 px-3 pt-4 pb-28 sm:px-8 sm:pt-6 md:pb-16">
        <Outlet />
      </main>
      <MobileTabBar />
      <ChunkIsland />
      <ConnectDrawer />
      <Onboarding />
    </div>
  );
}

function NotFound() {
  useTitle("Not found");
  return (
    <div className="flex flex-col items-center gap-5 py-28 text-center">
      <h1 className="display text-5xl sm:text-6xl">Off the ice.</h1>
      <p className="text-ink-2">That page doesn't exist.</p>
      <Link to="/" className={buttonClass("primary", "md")}>
        Back to trading
      </Link>
    </div>
  );
}

/** Any route that throws, and the whole app when a chunk from an older build can't load (main.tsx). */
export function RouteError({ error }: ErrorComponentProps) {
  const stale = isStaleChunkError(error);
  useTitle(stale ? "New version" : "Error");
  return (
    <div role="alert" className="flex flex-col items-center gap-5 py-28 text-center">
      <h1 className="display text-5xl sm:text-6xl">{stale ? "New version." : "Wiped out."}</h1>
      <p className="text-ink-2">{stale ? "skate9 was updated. Reload to get it." : "Something went wrong. Reload to try again."}</p>
      <button type="button" onClick={() => window.location.reload()} className={buttonClass("primary", "md")}>
        Reload
      </button>
    </div>
  );
}
