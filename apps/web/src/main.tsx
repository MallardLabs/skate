import "@rainbow-me/rainbowkit/styles.css";
import "./styles.css";

import { darkTheme, lightTheme, RainbowKitProvider } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WagmiProvider } from "wagmi";
import { useTheme } from "./lib/theme";
import { wagmiConfig } from "./lib/wagmi";
import { routeTree } from "./routeTree.gen";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 10_000, refetchOnWindowFocus: false, retry: 2 },
  },
});

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  scrollRestoration: true,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

type Theme = ReturnType<typeof lightTheme>;

const fontStack = '"Archivo Variable", ui-sans-serif, system-ui, sans-serif';

function rk(base: Theme, c: { accent: string; onAccent: string; modal: string; ink: string; ink2: string; line: string; sunk: string }): Theme {
  return {
    ...base,
    colors: {
      ...base.colors,
      accentColor: c.accent,
      accentColorForeground: c.onAccent,
      connectButtonBackground: c.modal,
      connectButtonInnerBackground: c.sunk,
      connectButtonText: c.ink,
      modalBackground: c.modal,
      modalBorder: c.line,
      modalText: c.ink,
      modalTextSecondary: c.ink2,
      profileForeground: c.modal,
      actionButtonSecondaryBackground: c.sunk,
      generalBorder: c.line,
      menuItemBackground: c.sunk,
    },
    fonts: { body: fontStack },
    radii: { ...base.radii, connectButton: "10px", actionButton: "10px", modal: "18px", menuButton: "10px" },
    shadows: { ...base.shadows, connectButton: "0 0 0 1px " + c.line },
  };
}

const themes = {
  light: rk(lightTheme(), {
    accent: "#1e40d8",
    onAccent: "#ffffff",
    modal: "#fbfdfe",
    ink: "#0c2236",
    ink2: "#405a6f",
    line: "#cbd8e1",
    sunk: "#e1eaf0",
  }),
  dark: rk(darkTheme(), {
    accent: "#7d95ff",
    onAccent: "#07122a",
    modal: "#0e1e2d",
    ink: "#e4eef5",
    ink2: "#a5bac9",
    line: "#1f3649",
    sunk: "#13283a",
  }),
};

function App() {
  const theme = useTheme();
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={themes[theme]} modalSize="compact" appInfo={{ appName: "Skate" }}>
          <RouterProvider router={router} />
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
