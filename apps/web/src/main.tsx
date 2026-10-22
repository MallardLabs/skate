import "@rainbow-me/rainbowkit/styles.css";
import "./styles.css";

import { darkTheme, RainbowKitProvider } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { domMax, LazyMotion, MotionConfig } from "motion/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WagmiProvider } from "wagmi";
import { BUILD_COMMIT } from "./lib/env";
import { reloadOnce, sessionStore } from "./lib/staleBuild";
import "./lib/theme"; // follows the OS from the start, not just once the menu has been opened
import { wagmiConfig } from "./lib/wagmi";
import { RouteError } from "./routes/__root";
import { routeTree } from "./routeTree.gen";

// Which commit this bundle is (<html data-build>), for bug reports and checking a deploy.
document.documentElement.dataset.build = BUILD_COMMIT;

// A route chunk from before a deploy is gone: load the new build (once; after that the route error shows).
window.addEventListener("vite:preloadError", (e) => {
  if (reloadOnce(sessionStore(), () => window.location.reload())) e.preventDefault();
});

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 10_000, refetchOnWindowFocus: false, retry: 2 },
  },
});

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  defaultErrorComponent: RouteError,
  scrollRestoration: true,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

/** RainbowKit in the app's black and white. */
const base = darkTheme({ accentColor: "#ffffff", accentColorForeground: "#000000", borderRadius: "large", overlayBlur: "small" });
const rainbowTheme: typeof base = {
  ...base,
  colors: {
    ...base.colors,
    modalBackground: "#0b0b0d",
    modalBorder: "rgba(255,255,255,0.08)",
    modalText: "#ffffff",
    modalTextSecondary: "#a1a1a8",
    modalBackdrop: "rgba(0,0,0,0.7)",
    actionButtonSecondaryBackground: "#151518",
    generalBorder: "rgba(255,255,255,0.08)",
    menuItemBackground: "#151518",
    profileForeground: "#0b0b0d",
    connectButtonBackground: "#151518",
    connectButtonInnerBackground: "#232327",
    connectButtonText: "#ffffff",
  },
  fonts: { body: '"Geist Variable", ui-sans-serif, system-ui, sans-serif' },
};

function App() {
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={rainbowTheme} modalSize="compact" appInfo={{ appName: "skate9" }}>
          <LazyMotion features={domMax} strict>
            <MotionConfig reducedMotion="user" transition={{ type: "spring", stiffness: 420, damping: 38 }}>
              <RouterProvider router={router} />
            </MotionConfig>
          </LazyMotion>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
