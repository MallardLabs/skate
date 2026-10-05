import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ command, mode }) => ({
  plugins: [
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    react(),
    tailwindcss(),
  ],
  // The dev-key wallet's throwaway key (e.g. in a gitignored .env.lab.local). Not VITE_-prefixed, so it never lands in
  // import.meta.env, and only `vite serve` inlines it: builds always get "".
  define: {
    __SKATE_DEV_WALLET_PK__: JSON.stringify(
      command === "serve" ? (loadEnv(mode, ".", "SKATE_").SKATE_DEV_WALLET_PK ?? "") : "",
    ),
  },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: { target: "es2022", sourcemap: false, chunkSizeWarningLimit: 900 },
}));
