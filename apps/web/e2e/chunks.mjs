// Chunks in the browser, on Robinhood Chain testnet with the dev-only "Dev key" wallet: a USDG open big enough to
// chunk -> the route row offers chunks -> open -> the order shrinks into the island -> open the island -> Portfolio's
// strip while it fills -> the island says done -> Activity folds the order into one entry.
// Prereqs: SKATE_DEV_WALLET_PK (funded with testnet USDG) in apps/web/.env.lab.local, `pnpm dev:lab` on :5173, and the
// deployed worker filling chunks.
// Usage: node e2e/chunks.mjs [--base http://localhost:5173] [--usdg 20000] [--width 1440]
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
const width = Number(opt("--width", "1440"));
const usdg = opt("--usdg", "20000");
const OUT = fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
await ctx.addInitScript(() => {
  localStorage.setItem("skate.devkey.connected", "1");
  localStorage.setItem("skate9:onboarded", "1");
  sessionStorage.setItem("skate9:intro", "1");
});
const page = await ctx.newPage();
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
const shot = async (name, full = false) => {
  const path = join(OUT, `chunks-${name}-${width}.png`);
  await page.screenshot({ path, fullPage: full });
  console.log(`  screenshot ${path}`);
};
const step = (s) => console.log(`\n» ${s}`);
const T = 120_000;
const island = page.locator("[role=status][aria-live=polite]");

try {
  step(`Trade: ${usdg} USDG into NVDA at 3x`);
  await page.goto(`${BASE}/?m=NVDA`, { waitUntil: "networkidle" });
  const amount = page.locator("input[inputmode=decimal]").first();
  await amount.fill(usdg, { timeout: T });
  const ruler = page.locator("input[type=range]").first();
  await ruler.evaluate((el) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "3");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.getByText(/^\d+ chunks$/).first().waitFor({ timeout: T });
  console.log(`  route row: ${(await page.getByText(/^\d+ chunks$/).first().innerText())}`);
  await page.waitForTimeout(1500);
  await shot("1-offer");

  step("Switch to one trade and back");
  await page.getByRole("button", { name: /Switch to one trade/ }).click();
  await page.getByText("Now", { exact: true }).waitFor({ timeout: T });
  await shot("2-now");
  await page.getByRole("button", { name: /Switch to chunks/ }).click();
  await page.getByText(/^\d+ chunks$/).first().waitFor({ timeout: T });

  step("Open in chunks");
  await page.getByRole("button", { name: /^(Open .* long|Increase to .*)$/ }).click({ timeout: T });
  await island.waitFor({ timeout: T });
  await page.waitForTimeout(1200);
  await shot("3-island");

  step("Open the island");
  await island.locator("button").first().click();
  await page.waitForTimeout(900);
  await shot("4-island-open");
  await page.getByRole("button", { name: "Fold the island" }).click();

  step("Portfolio while it fills");
  await page.goto(`${BASE}/portfolio`, { waitUntil: "networkidle" });
  await page.getByText(/in chunks$/).first().waitFor({ timeout: T });
  await page.waitForTimeout(800);
  await shot("5-portfolio");

  step("Wait for the keeper to fill the rest");
  await island.getByText(/^Saved|^Done$/).first().waitFor({ timeout: 6 * 60_000 });
  await page.waitForTimeout(800);
  await shot("6-done");

  step("Activity");
  await page.goto(`${BASE}/activity`, { waitUntil: "networkidle" });
  await page.getByText(/in \d+ chunks/).first().waitFor({ timeout: T });
  await shot("7-activity");
} catch (e) {
  console.error("FAILED:", e.message);
  await shot("failed", true);
  process.exitCode = 1;
} finally {
  if (problems.length) console.log(`\nConsole problems:\n${[...new Set(problems)].slice(0, 12).join("\n")}`);
  await browser.close();
}
