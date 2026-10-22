import { defineConfig } from "vitest/config";

// Unit tests only: plain TS in node, without the app's vite plugins (router codegen, tailwind, page meta).
export default defineConfig({
  define: { __SKATE_DEV_WALLET_PK__: '""', __SKATE_COMMIT__: '"test"' },
  test: {
    include: ["src/**/*.test.{ts,tsx}", "test/**/*.test.{ts,tsx}"],
    environment: "node",
    passWithNoTests: true,
  },
});
