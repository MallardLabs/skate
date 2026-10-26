// The Base Sepolia mirror in the browser, with the dev-only "Dev key" wallet: the faucet hands out USDC and NVDAc ->
// the market picker lists Base's markets with what each can lend -> a trade shows the Borrowable row, and the button
// says when an order needs more than the market can lend -> a 2x NVDAc long opens -> Portfolio shows it.
// Prereqs: SKATE_DEV_WALLET_PK in apps/web/.env.lab.local with Base Sepolia ETH, and `pnpm dev:lab`. --rpc points the
// app's Base Sepolia reads (this browser's RPC setting) somewhere else, e.g. a local fork.
// Usage: node e2e/base.mjs [--base http://localhost:5173] [--rpc http://127.0.0.1:8547] [--width 1440]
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
const RPC = opt("--rpc", "");
const width = Number(opt("--width", "1440"));
const OUT = fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
await ctx.addInitScript((rpc) => {
  localStorage.setItem("skate.devkey.connected", "1");
  localStorage.setItem("skate9:onboarded", "1");
  localStorage.setItem("skate9:network", "base");
  if (rpc) localStorage.setItem("skate9:rpc:84532", rpc);
  sessionStorage.setItem("skate9:intro", "1");
}, RPC);
const page = await ctx.newPage();
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
const shot = async (name, full = false) => {
  const path = join(OUT, `base-${name}-${width}.png`);
  await page.screenshot({ path, fullPage: full });
  console.log(`  screenshot ${path}`);
};
const step = (s) => console.log(`\n» ${s}`);
const T = 90_000;

try {
  step("Faucet: USDC and NVDAc");
  await page.goto(`${BASE}/faucet`, { waitUntil: "networkidle" });
  await page.getByText("Base Sepolia", { exact: true }).first().waitFor({ timeout: T });
  for (const sym of ["USDC", "NVDAc"]) {
    await page.getByRole("button", { name: new RegExp(`^Get .*${sym}$`) }).click({ timeout: T });
    await page.getByText("Minted").first().waitFor({ timeout: T });
    console.log(`  minted ${sym}`);
  }
  await page.waitForTimeout(1500);
  await shot("1-faucet");

  step("Trade: the market picker");
  await page.goto(`${BASE}/?m=NVDAc`, { waitUntil: "networkidle" });
  // A wallet on another chain (the dev key reconnects on the first one) is asked to switch, as a user would be.
  const switchBtn = page.getByRole("button", { name: "Switch network" }).first();
  if (await switchBtn.isVisible().catch(() => false)) {
    await switchBtn.click();
    await switchBtn.waitFor({ state: "hidden", timeout: T });
    console.log("  switched the wallet to Base Sepolia");
  }
  await page.getByRole("button", { name: /NVDAc.*change market/ }).click({ timeout: T });
  await page.getByRole("listbox", { name: "Markets" }).waitFor({ timeout: T });
  await page.waitForTimeout(1500);
  await shot("2-picker");
  await page.getByRole("option", { name: /NVDAc/ }).click();

  step("Trade: 1,000 USDC at 2x");
  await page.getByRole("button", { name: /^(USDC|NVDAc)$/ }).first().click({ timeout: T }).catch(() => {});
  const usdc = page.getByRole("menuitemradio", { name: /USDC/ }).or(page.getByRole("option", { name: /USDC/ }));
  if (await usdc.count()) await usdc.first().click();
  const amount = page.locator("input[inputmode=decimal]").first();
  await amount.fill("1000", { timeout: T });
  const ruler = page.locator("input[type=range]").first();
  await ruler.evaluate((el) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "2");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.getByText("Borrowable").first().waitFor({ timeout: T });
  // "Increase to 2.00×" when an earlier run left a position.
  const OPEN = /^(Open 2× long|Increase to 2\.00×)$/;
  await page.getByRole("button", { name: OPEN }).waitFor({ timeout: T });
  await page.waitForTimeout(1500);
  await shot("3-trade");

  step("Trade: more than the market can lend");
  await amount.fill("9000");
  await page.getByRole("button", { name: /^Only .* to borrow$/ }).waitFor({ timeout: T });
  console.log(`  button: ${await page.getByRole("button", { name: /^Only .* to borrow$/ }).innerText()}`);
  await page.waitForTimeout(800);
  await shot("4-too-big");

  step("Open the 2x long");
  await amount.fill("1000");
  const open = page.getByRole("button", { name: OPEN });
  await open.waitFor({ timeout: T });
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /^(Open 2× long|Increase to 2\.00×)$/.test(b.textContent?.trim() ?? "") && !b.disabled), null, { timeout: T });
  await open.click();
  await page.getByText(/View position/i).first().waitFor({ timeout: 180_000 });
  await page.waitForTimeout(1500);
  await shot("5-opened");

  step("Portfolio");
  // In the app, not a reload: the dev key reconnects on the first chain after one.
  await page.getByRole("link", { name: "View position" }).or(page.getByRole("button", { name: "View position" })).first().click();
  await page.getByText("NVDAc").first().waitFor({ timeout: T });
  await page.waitForTimeout(2500);
  await shot("6-portfolio");
} catch (e) {
  console.error(`\nFAILED: ${e.message.split("\n")[0]}`);
  await shot("failed").catch(() => {});
  process.exitCode = 1;
} finally {
  if (problems.length) console.log(`\nConsole problems:\n  ${[...new Set(problems)].slice(0, 15).join("\n  ")}`);
  await browser.close();
}
