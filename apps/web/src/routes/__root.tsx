import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import { Footer, Header, TabBar } from "../components/Header";
import { buttonClass } from "../components/ui";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Root,
  notFoundComponent: NotFound,
});

function Root() {
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only z-dialog rounded-control bg-blue px-4 py-2 text-on-blue focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>
      <Header />
      <main id="main" className="mx-auto w-full max-w-[1200px] flex-1 px-4 pt-6 pb-10 sm:px-6 sm:pt-10">
        <Outlet />
      </main>
      <Footer />
      {/* room for the phone tab bar */}
      <div className="h-16 md:hidden" aria-hidden />
      <TabBar />
    </div>
  );
}

function NotFound() {
  return (
    <div className="py-20">
      <h1 className="display text-5xl">Off the ice.</h1>
      <p className="mt-4 text-ink-2">That page doesn't exist.</p>
      <Link to="/" className={buttonClass("primary", "md", "mt-6")}>
        Back to markets
      </Link>
    </div>
  );
}
