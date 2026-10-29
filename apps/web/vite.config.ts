import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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
  "/earn": { title: "Earn | skate9", description: "Earn more on dollars: loop Spark's spUSDG in one transaction.", image: "earn" },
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

/** Whether a dev-server `host` setting keeps it on this machine (Vite's default, `localhost`, does). */
export function isLoopbackHost(host: string | boolean | undefined): boolean {
  if (host === undefined || host === false) return true;
  if (host === true) return false;
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** `vite serve` inlines the dev-wallet key; refuse to serve it to the network (`--host`). */
function devKeyGuard(hasKey: boolean): Plugin {
  return {
    name: "skate9-dev-key-guard",
    apply: "serve",
    configResolved(c) {
      if (hasKey && !isLoopbackHost(c.server.host)) {
        throw new Error("SKATE_DEV_WALLET_PK is set, so the dev server stays on localhost. Drop --host or unset the key.");
      }
    },
  };
}

/**
 * A production bundle may only call public https endpoints (the worker, the first RPC every visitor tries): a stray
 * .env.local aimed at a local worker or anvil node must not ship.
 */
export function checkPublicUrl(name: string, url: string | undefined) {
  if (!url) return;
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    /* refused below */
  }
  const local = !u || isLoopbackHost(u.hostname) || u.hostname === "0.0.0.0" || u.hostname.endsWith(".localhost");
  if (!u || u.protocol !== "https:" || local) {
    throw new Error(`${name} must be a public https URL in a production build, not ${url}.`);
  }
}

type Git = (...args: string[]) => string;
const runGit: Git = (...args) =>
  execFileSync("git", args, { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * What reaches the bundle: the app, the SDK, the worker's shared code, the root manifest and lockfile (overrides), the
 * legal pages' text and the deployment files the docs read. stampCoversBundle fails a build that bundles anything else.
 */
const SOURCES = [
  ".",
  "../../packages/sdk",
  "../../apps/worker/src",
  "../../package.json",
  "../../pnpm-lock.yaml",
  "../../pnpm-workspace.yaml",
  "../../docs/legal",
  "../../contracts/deployments/46630.json",
  "../../contracts/deployments/46630.lab.json",
];

/**
 * Files a build bundles from outside SOURCES (node_modules aside), relative to the app: a change to one wouldn't mark
 * the stamp dirty. `ids` are the module ids the bundler read, as absolute paths (a query like ?raw is dropped).
 */
export function unstamped(ids: Iterable<string>, app = fileURLToPath(new URL(".", import.meta.url))): string[] {
  const under = (dir: string, file: string) => {
    const r = relative(dir, file);
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  const roots = SOURCES.map((s) => resolve(app, s));
  const out = new Set<string>();
  for (const id of ids) {
    if (id.startsWith("\0")) continue; // virtual: no file
    const file = id.replace(/[?#].*$/, "");
    if (!isAbsolute(file) || /[\\/]node_modules[\\/]/.test(file)) continue;
    if (!roots.some((r) => under(r, file))) out.add(relative(app, file).split(sep).join("/"));
  }
  return [...out].sort();
}

/** A build stops when it bundles a file the stamp doesn't cover (unstamped): add it to SOURCES. */
function stampCoversBundle(): Plugin {
  return {
    name: "skate9-stamp-covers-bundle",
    apply: "build",
    generateBundle() {
      const strays = unstamped(this.getModuleIds());
      if (strays.length) this.error(`The bundle takes files the release stamp doesn't cover (SOURCES in vite.config.ts): ${strays.join(", ")}`);
    },
  };
}

/** The commit being built, with "-dirty" when any of SOURCES has uncommitted changes; "unknown" without git. */
export function gitCommit(git: Git = runGit): string {
  try {
    const dirty = git("status", "--porcelain", "--", ...SOURCES) !== "";
    return git("rev-parse", "HEAD") + (dirty ? "-dirty" : "");
  } catch {
    return "unknown";
  }
}

/** A release (SKATE_RELEASE=1, set by `pnpm run deploy`) ships only a committed tree, so its stamp names what's live. */
export function checkReleaseStamp(stamp: string) {
  if (!/^[0-9a-f]{40}$/.test(stamp)) throw new Error(`A release builds only from a clean commit, not "${stamp}". Commit first.`);
}

export default defineConfig(({ command, mode }) => {
  const devKey = command === "serve" ? (loadEnv(mode, ".", "SKATE_").SKATE_DEV_WALLET_PK ?? "") : "";
  const commit = gitCommit();
  if (command === "build") {
    const env = loadEnv(mode, ".", "VITE_");
    checkPublicUrl("VITE_FUNDING_API_URL", env.VITE_FUNDING_API_URL);
    checkPublicUrl("VITE_ROBINHOOD_RPC_URL", env.VITE_ROBINHOOD_RPC_URL);
    if (process.env.SKATE_RELEASE === "1") checkReleaseStamp(commit);
  }
  return {
    plugins: [
      tanstackRouter({ target: "react", autoCodeSplitting: true }),
      react(),
      tailwindcss(),
      pageMeta(),
      devKeyGuard(devKey !== ""),
      stampCoversBundle(),
    ],
    define: {
      // The dev-key wallet's throwaway key (e.g. in a gitignored .env.lab.local). Not VITE_-prefixed, so it never lands
      // in import.meta.env, and only `vite serve` inlines it: builds always get "".
      __SKATE_DEV_WALLET_PK__: JSON.stringify(devKey),
      __SKATE_COMMIT__: JSON.stringify(commit),
    },
    // localhost only: `vite serve` inlines the dev key (devKeyGuard refuses --host while one is set).
    server: { host: "localhost", port: 5173, strictPort: true },
    preview: { port: 4173, strictPort: true },
    build: { target: "es2022", sourcemap: false, chunkSizeWarningLimit: 900 },
  };
});
