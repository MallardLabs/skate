// Moving a wallet-held position into the skate9 account, then a big add in chunks, in the browser on Robinhood Chain
// testnet with the dev-only "Dev key" wallet: the trade form points to the move -> Portfolio's Move strip -> moved ->
// a big USDG add at a low leverage offers many chunks (and shows where trims start) -> the island -> Activity.
// Prereqs: the dev wallet holds a wallet-held NVDA position and enough testnet USDG, `pnpm dev:lab` on :5173, and the
// deployed worker filling chunks.
// Usage: node e2e/moves.mjs [--base http://localhost:5173] [--usdg 2000000] [--lev 1.15] [--width 1440]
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
const usdg = opt("--usdg", "2000000");
const lev = opt("--lev", "1.15");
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
  const path = join(OUT, `moves-${name}-${width}.png`);
  await page.screenshot({ path, fullPage: full });
  console.log(`  screenshot ${path}`);
};
const step = (s) => console.log(`\n» ${s}`);
const T = 120_000;
const setLev = (v) =>
  page.locator("input[type=range]").first().evaluate((el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, v);

try {
  step("Trade points a wallet-held position to the move");
  await page.goto(`${BASE}/?m=NVDA`, { waitUntil: "networkidle" });
  const walletHeld = await page
    .getByText("This position is in your wallet")
    .waitFor({ timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (walletHeld) {
    await shot("1-trade-notice");
    step("Portfolio: move it");
    await page.goto(`${BASE}/portfolio`, { waitUntil: "networkidle" });
    await page.getByText("Held by your wallet").first().waitFor({ timeout: T });
    await shot("2-move-strip");
    await page.getByRole("button", { name: "Move", exact: true }).first().click();
    await page.getByText("Held by your wallet").first().waitFor({ state: "detached", timeout: T });
  } else {
    console.log("  already moved");
    await page.goto(`${BASE}/portfolio`, { waitUntil: "networkidle" });
  }

  await page.waitForTimeout(1500);
  await shot("3-moved");

  step(`Trade: ${usdg} USDG at ${lev}x`);
  await page.goto(`${BASE}/?m=NVDA`, { waitUntil: "networkidle" });
  await page.locator("input[inputmode=decimal]").first().fill(usdg, { timeout: T });
  await setLev(lev);
  await page.getByText(/^\d+ chunks$/).first().waitFor({ timeout: T });
  console.log(`  route row: ${await page.getByText(/^\d+ chunks$/).first().innerText()}, ${await page.getByText(/^\d+ min$/).first().innerText()}`);
  await page.waitForTimeout(1500);
  await shot("4-offer");

  step("Open in chunks");
  await page.getByRole("button", { name: /^(Open .* long|Increase to .*)$/ }).click({ timeout: T });
  const island = page.locator("[role=status][aria-live=polite]");
  await island.waitFor({ timeout: T });
  await page.waitForTimeout(1200);
  await shot("5-island");
  await island.locator("button").first().click();
  await page.waitForTimeout(900);
  await shot("6-island-open");
  await page.getByRole("button", { name: "Fold the island" }).click();

  step("Activity");
  await page.goto(`${BASE}/activity`, { waitUntil: "networkidle" });
  await page.getByText(/Moved NVDA to your account/).first().waitFor({ timeout: T });
  await shot("7-activity");
} catch (e) {
  console.error("FAILED:", e.message);
  await shot("failed", true);
  process.exitCode = 1;
} finally {
  if (problems.length) console.log(`\nConsole problems:\n${[...new Set(problems)].slice(0, 12).join("\n")}`);
  await browser.close();
}
