import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

/*
 * Link previews. Crawlers don't run JavaScript, so every shareable route gets its own HTML file (docs.html, ...) with
 * its title, description and OG image; Cloudflare's static assets serve /docs from docs.html and fall back to the SPA
 * shell for everything else. Images live in public/og (designed in docs/skate.pen, "OG — *").
 */
const PAGES: Record<string, { title: string; description: string; image: string }> = {
  "/": {
    title: "skate9: the cheapest way to get leverage",
    description: "Leveraged longs on stocks and crypto in one transaction, for less than perp funding.",
    image: "default",
  },
  "/earn": { title: "Earn | skate9", description: "Earn more on dollars: loop Maple's syrupUSDG in one transaction.", image: "earn" },
  "/portfolio": { title: "Portfolio | skate9", description: "Your leveraged positions on skate9.", image: "default" },
  "/activity": { title: "Activity | skate9", description: "Your skate9 history.", image: "default" },
  "/faucet": { title: "Testnet faucet | skate9", description: "Mint test tokens and try skate9 on Robinhood Chain.", image: "faucet" },
  "/docs": { title: "How skate9 works", description: "One transaction. No loops. Less than perp funding.", image: "docs" },
  "/docs/advanced": {
    title: "Advanced | skate9",
    description: "Markets, mainnet-derived rates, Uniswap v4 pools and MEV protection, live from testnet.",
    image: "docs",
  },
  "/terms": { title: "Terms of Use | skate9", description: "The rules for using skate9.", image: "terms" },
  "/privacy": { title: "Privacy Policy | skate9", description: "What skate9 sees, and what it doesn't.", image: "privacy" },
};

function pageMeta(): Plugin {
  let site = "";
  let outDir = "dist";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const tags = (path: string) => {
    const p = PAGES[path]!;
    const url = site + (path === "/" ? "/" : path);
    const img = `${site}/og/${p.image}.png`;
    return [
      `<title>${esc(p.title)}</title>`,
      `<meta name="description" content="${esc(p.description)}" />`,
      `<link rel="canonical" href="${url}" />`,
      `<meta property="og:type" content="website" />`,
      `<meta property="og:site_name" content="skate9" />`,
      `<meta property="og:title" content="${esc(p.title)}" />`,
      `<meta property="og:description" content="${esc(p.description)}" />`,
      `<meta property="og:url" content="${url}" />`,
      `<meta property="og:image" content="${img}" />`,
      `<meta property="og:image:width" content="1200" />`,
      `<meta property="og:image:height" content="630" />`,
      `<meta property="og:image:alt" content="${esc(p.title)}" />`,
      `<meta name="twitter:card" content="summary_large_image" />`,
      `<meta name="twitter:title" content="${esc(p.title)}" />`,
      `<meta name="twitter:description" content="${esc(p.description)}" />`,
      `<meta name="twitter:image" content="${img}" />`,
    ].join("\n    ");
  };
  const inject = (html: string, path: string) => html.replace(/<!--meta-->[\s\S]*?<!--\/meta-->/, `<!--meta-->${tags(path)}<!--/meta-->`);
  return {
    name: "skate9-page-meta",
    configResolved(c) {
      site = (loadEnv(c.mode, c.root, "VITE_").VITE_SITE_URL || "https://skate.mallard.workers.dev").replace(/\/$/, "");
      outDir = c.build.outDir;
    },
    transformIndexHtml: (html) => inject(html, "/"),
    closeBundle() {
      let shell: string;
      try {
        shell = readFileSync(join(outDir, "index.html"), "utf8");
      } catch {
        return; // dev server: nothing was written
      }
      for (const path of Object.keys(PAGES)) {
        if (path === "/") continue;
        const file = join(outDir, `${path.slice(1)}.html`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, inject(shell, path));
      }
    },
  };
}

export default defineConfig(({ command, mode }) => ({
  plugins: [
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    pageMeta(),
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
