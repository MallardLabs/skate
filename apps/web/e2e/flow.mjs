// End-to-end on anvil with the mock "Anvil dev account #2" wallet:
// faucet NVDA -> open 3x -> see it on /positions -> deleverage to 2x -> close.
// Prereqs: anvil on :8545 with Skate deployed, `pnpm dev:anvil` on :5173.
// Usage: node e2e/flow.mjs [--base http://localhost:5173] [--theme dark] [--width 390]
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
const theme = opt("--theme", "light");
const width = Number(opt("--width", "1440"));
const OUT = fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
await ctx.addInitScript((t) => {
  localStorage.setItem("skate.theme", t);
  localStorage.setItem("skate.anvil.connected", "1");
}, theme);
const page = await ctx.newPage();
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));

const shot = async (name) => {
  await page.addStyleTag({ content: "header{position:relative!important} #root>div{position:relative} nav.fixed{position:absolute!important}" });
  return page.screenshot({ path: join(OUT, `flow-${name}-${width}-${theme}.png`), fullPage: true });
};
const step = (s) => console.log(`\n» ${s}`);
const T = 60_000;

try {
  step("Faucet: mint NVDA");
  await page.goto(`${BASE}/faucet`, { waitUntil: "networkidle" });
  const nvdaRow = page.locator("li", { has: page.getByText("NVIDIA (mock)") });
  await nvdaRow.getByRole("button", { name: /^Get .*NVDA/ }).click({ timeout: T });
  await nvdaRow.getByText(/Minted/).waitFor({ timeout: T });
  console.log("  minted:", await nvdaRow.getByText(/Minted/).innerText());
  await shot("1-faucet");

  step("Multiply: open 3x NVDA with 10 NVDA");
  await page.getByRole("link", { name: "Multiply" }).first().click();
  await page.waitForURL(/multiply\/NVDA/);
  await page.getByLabel("Amount of NVDA").fill("10");
  await page.getByRole("button", { name: "3×", exact: true }).click();
  const openBtn = page.getByRole("button", { name: /^(Open 3\.00× long|Increase to 3\.00×)$/ });
  await openBtn.waitFor({ timeout: T });
  await page.waitForFunction(
    () => [...document.querySelectorAll("button")].some((b) => /^(Open 3\.00× long|Increase to 3\.00×)$/.test(b.textContent?.trim() ?? "") && !b.disabled),
    null,
    { timeout: T },
  );
  await shot("2-multiply-preview");
  await openBtn.click();
  await page.getByText(/position is open/).waitFor({ timeout: T });
  await shot("3-multiply-opened");
  console.log("  opened");

  step("Positions: see the NVDA position");
  await page.getByRole("link", { name: "View position" }).click();
  await page.waitForURL(/positions/);
  const card = page.getByRole("article", { name: "NVDA position" });
  await card.waitFor({ timeout: T });
  const lev1 = await card.locator(".text-5xl").innerText();
  console.log("  leverage:", lev1);
  if (Math.abs(parseFloat(lev1) - 3) > 0.05) throw new Error(`Expected ~3x, got ${lev1}`);
  await shot("4-positions");

  step("Adjust: deleverage to 2x");
  await card.getByRole("button", { name: "Adjust leverage" }).click();
  const levField = card.getByLabel("Target leverage multiple");
  await levField.fill("2");
  await levField.press("Enter");
  const reduceBtn = card.getByRole("button", { name: "Reduce to 2.00×" });
  await page.waitForFunction(
    () => [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Reduce to 2.00×" && !b.disabled),
    null,
    { timeout: T },
  );
  await shot("5-adjust-preview");
  await reduceBtn.click();
  await card.getByText("Leverage set to 2.00×.").waitFor({ timeout: T });
  await page.waitForFunction(
    () => {
      const el = document.querySelector('article[aria-label="NVDA position"] .text-5xl');
      return el && Math.abs(parseFloat(el.textContent ?? "0") - 2) < 0.05;
    },
    null,
    { timeout: T },
  );
  console.log("  leverage:", await card.locator(".text-5xl").innerText());
  await shot("6-adjusted");

  step("Close to NVDA");
  await card.getByRole("button", { name: "Close", exact: true }).click();
  const closeBtn = card.getByRole("button", { name: "Close position" });
  await page.waitForFunction(
    () => [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Close position" && !b.disabled),
    null,
    { timeout: T },
  );
  await shot("7-close-preview");
  await closeBtn.click();
  await page.getByText("Your NVDA position is closed").waitFor({ timeout: T });
  await page.getByRole("article", { name: "NVDA position" }).waitFor({ state: "detached", timeout: T });
  await shot("8-closed");
  console.log("  closed");

  step("USDG path: mint USDG, open 2x cbBTC from 1,000 USDG, close to USDG");
  await page.getByRole("link", { name: "Faucet" }).first().click();
  const usdgRow = page.locator("li", { has: page.getByText("Global Dollar (mock)") });
  await usdgRow.getByRole("button", { name: /^Get .*USDG/ }).click({ timeout: T });
  await usdgRow.getByText(/Minted/).waitFor({ timeout: T });
  await page.goto(`${BASE}/multiply/cbBTC`, { waitUntil: "networkidle" });
  await page.locator("label", { hasText: /^USDG$/ }).click();
  await page.getByLabel("Amount of USDG").fill("1000");
  await page.getByRole("button", { name: "2×", exact: true }).click();
  const open2 = /^(Open 2\.00× long|Increase to 2\.00×)$/;
  await page.waitForFunction(
    (src) => [...document.querySelectorAll("button")].some((b) => new RegExp(src).test(b.textContent?.trim() ?? "") && !b.disabled),
    open2.source,
    { timeout: T },
  );
  await shot("9-cbbtc-preview");
  await page.getByRole("button", { name: open2 }).click();
  await page.getByText(/position is open/).waitFor({ timeout: T });
  await page.getByRole("link", { name: "View position" }).click();
  const btc = page.getByRole("article", { name: "cbBTC position" });
  await btc.waitFor({ timeout: T });
  console.log("  cbBTC leverage:", await btc.locator(".text-5xl").innerText());
  await btc.getByRole("button", { name: "Close", exact: true }).click();
  await btc.locator("label", { hasText: /^USDG$/ }).click();
  await page.waitForFunction(
    () => [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Close position" && !b.disabled),
    null,
    { timeout: T },
  );
  await shot("10-cbbtc-close-preview");
  await btc.getByRole("button", { name: "Close position" }).click();
  await page.getByText("Your cbBTC position is closed").waitFor({ timeout: T });
  console.log("  closed to USDG");
  console.log("\nE2E PASSED");
} catch (e) {
  console.error("\nE2E FAILED:", e.message);
  await shot("failure");
  process.exitCode = 1;
} finally {
  console.log(problems.length ? `\n${problems.length} console problems:\n${problems.join("\n")}` : "\nNo console errors.");
  await browser.close();
}
