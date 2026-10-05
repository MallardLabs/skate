// Screenshot every page in light/dark at desktop and phone widths, and collect console errors.
// Usage: node e2e/screens.mjs [--base http://localhost:5173] [--connected] [--only markets] [--suffix name]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const BASE = opt("--base", "http://localhost:5173");
const connected = args.includes("--connected");
const only = opt("--only", null);
const suffix = opt("--suffix", connected ? "connected" : "");
const OUT = fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(OUT, { recursive: true });

const pages = [
  ["/", "markets"],
  ["/multiply/NVDA", "multiply"],
  ["/positions", "positions"],
  ["/compare", "compare"],
  ["/faucet", "faucet"],
].filter(([, n]) => !only || n === only);
const widths = [
  [1440, 900, "desktop"],
  [390, 844, "mobile"],
];
const themes = ["light", "dark"];

const browser = await chromium.launch();
const errors = [];
for (const theme of themes) {
  for (const [w, h, label] of widths) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: label === "mobile" ? 2 : 1, colorScheme: theme });
    await ctx.addInitScript(
      ([t, c]) => {
        localStorage.setItem("skate.theme", t);
        if (c) localStorage.setItem("skate.anvil.connected", "1");
        else localStorage.removeItem("skate.anvil.connected");
      },
      [theme, connected],
    );
    const page = await ctx.newPage();
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`[${theme}/${label}] ${page.url()} :: ${m.text()}`);
    });
    page.on("pageerror", (e) => errors.push(`[${theme}/${label}] ${page.url()} :: pageerror ${e.message}`));
    for (const [path, name] of pages) {
      await page.goto(BASE + path, { waitUntil: "networkidle" });
      await page.waitForTimeout(1200);
      // Full-page captures: pin sticky/fixed chrome to the document so it isn't painted mid-page.
      await page.addStyleTag({ content: "header{position:relative!important} #root>div{position:relative} nav.fixed{position:absolute!important}" });
      const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
      if (scrollW > w) errors.push(`[${theme}/${label}] ${path} :: horizontal overflow ${scrollW}px > ${w}px`);
      const file = `${name}-${label}-${theme}${suffix ? "-" + suffix : ""}.png`;
      await page.screenshot({ path: join(OUT, file), fullPage: true });
      console.log("saved", file);
    }
    await ctx.close();
  }
}
await browser.close();
console.log(errors.length ? `\n${errors.length} problems:\n` + errors.join("\n") : "\nNo console errors or overflow.");
