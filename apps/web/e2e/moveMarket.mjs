// Moving a whole position to another market with the same collateral (account v12's migrateMarket), in the browser
// with the dev-only "Dev key" wallet: Portfolio's NVDA row -> the Move tab -> pick NVDA Galaxy (or --to) -> before and
// after, how it fits, the fee -> Move -> the row on its new market -> Activity's "Moved to" row.
// Prereqs: account v12 deployed on the chain the app reads (not before v12 ships to testnet), the dev wallet's v12
// account holding an NVDA position, enough testnet USDG in the wallet for a pay-down, and `pnpm dev:lab` on :5173.
// Usage: node e2e/moveMarket.mjs [--base http://localhost:5173] [--from NVDA] [--to NVDA-galaxy] [--label "NVDA Galaxy"]
//        [--fit "Wallet USDG"] [--width 1440]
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
const from = opt("--from", "NVDA");
const to = opt("--to", "NVDA-galaxy");
const label = opt("--label", "NVDA Galaxy");
const fit = opt("--fit", null);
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
  const path = join(OUT, `moveMarket-${name}-${width}.png`);
  await page.screenshot({ path, fullPage: full });
  console.log(`  screenshot ${path}`);
};
const step = (s) => console.log(`\n» ${s}`);
const T = 120_000;

try {
  step(`Portfolio: open the ${from} row`);
  await page.goto(`${BASE}/portfolio?m=${encodeURIComponent(from)}`, { waitUntil: "networkidle" });
  await page.getByRole("radiogroup", { name: /^Manage / }).first().waitFor({ timeout: T });
  const nudge = await page
    .getByText(/^(Market closing\. Move to .+\.|Save .+ on .+\. Move\?)$/)
    .first()
    .innerText({ timeout: 5_000 })
    .catch(() => null);
  if (nudge) console.log(`  nudge: ${nudge}`);
  await shot("1-row");

  step("Move tab");
  await page.getByRole("radio", { name: "Move", exact: true }).check({ force: true, timeout: T });
  await page.getByRole("radiogroup", { name: "Move to" }).waitFor({ timeout: T });
  await shot("2-targets");

  step(`Pick ${label}`);
  await page.getByRole("radiogroup", { name: "Move to" }).getByRole("radio", { name: new RegExp(`^${label}`) }).check({ force: true, timeout: T });
  if (fit) {
    await page.getByRole("radiogroup", { name: "How to fit" }).getByRole("radio", { name: fit, exact: true }).check({ force: true, timeout: T });
  }
  const button = page.getByRole("button", { name: `Move to ${label}` });
  await button.waitFor({ timeout: T });
  await page.waitForFunction((name) => [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === name && !b.disabled), `Move to ${label}`, {
    timeout: T,
  });
  const fee = await page.getByText("skate9 fee").first().locator("xpath=..").innerText().catch(() => "?");
  console.log(`  ${fee.replace(/\s+/g, " ")}`);
  await shot("3-preview");

  step("Move");
  await button.click();
  await page.getByText(`Moved to ${label}.`).waitFor({ timeout: T });
  await shot("4-moved");

  step(`Portfolio: the position on ${label}`);
  await page.goto(`${BASE}/portfolio?m=${encodeURIComponent(to)}`, { waitUntil: "networkidle" });
  await page.getByRole("article", { name: `${label} position` }).waitFor({ timeout: T });
  await page.waitForTimeout(1200);
  await shot("5-new-row");

  step("Activity");
  await page.goto(`${BASE}/activity`, { waitUntil: "networkidle" });
  await page.getByText(`Moved to ${label}`).first().waitFor({ timeout: T });
  await shot("6-activity");
} catch (e) {
  console.error("FAILED:", e.message);
  await shot("failed", true);
  process.exitCode = 1;
} finally {
  if (problems.length) console.log(`\nConsole problems:\n${[...new Set(problems)].slice(0, 12).join("\n")}`);
  await browser.close();
}
