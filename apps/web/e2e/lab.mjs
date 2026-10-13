// Liquidation lab in the browser, on Robinhood Chain testnet with the dev-only "Dev key" wallet:
// faucet LAB -> open 3x on Trade -> Portfolio -> crash LAB just below the liquidation price (lab:price) ->
// the row turns red ("Can be liquidated now") -> optionally liquidate (lab:liquidate) -> reset LAB to $100.
// Prereqs: SKATE_DEV_WALLET_PK (a funded throwaway) in apps/web/.env.lab.local, `pnpm dev:lab` on :5173, and the
// deployer's env loaded for the price/liquidate helpers: set -a; . contracts/.env; set +a
// Usage: node e2e/lab.mjs [--base http://localhost:5173] [--liquidate] [--equity 10] [--width 1440]
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { privateKeyToAccount } from "viem/accounts";

const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const BASE = opt("--base", "http://localhost:5173");
const width = Number(opt("--width", "1440"));
const equity = opt("--equity", "10");
const doLiquidate = args.includes("--liquidate");
const OUT = fileURLToPath(new URL("../screenshots/", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
mkdirSync(OUT, { recursive: true });

if (!process.env.DEPLOYER_PK) throw new Error("Load the deployer env first: set -a; . contracts/.env; set +a");
const envFile = readFileSync(new URL("../.env.lab.local", import.meta.url), "utf8");
const pk = envFile.match(/^SKATE_DEV_WALLET_PK=(0x[0-9a-fA-F]{64})\s*$/m)?.[1];
if (!pk) throw new Error("No SKATE_DEV_WALLET_PK in apps/web/.env.lab.local");
const user = privateKeyToAccount(pk).address;

/** Run an @skate/sdk lab script (lab:price / lab:liquidate) with the deployer env inherited. */
const lab = (script, ...rest) => {
  const r = spawnSync(`pnpm --silent --filter @skate/sdk ${script} ${rest.join(" ")}`, { cwd: ROOT, stdio: "inherit", shell: true });
  if (r.status !== 0) throw new Error(`${script} ${rest.join(" ")} failed`);
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
await ctx.addInitScript(() => {
  localStorage.setItem("skate.devkey.connected", "1");
  // Skip the first-load intro and the onboarding tour.
  localStorage.setItem("skate9:onboarded", "1");
  sessionStorage.setItem("skate9:intro", "1");
});
const page = await ctx.newPage();
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));

const shot = async (name) => {
  const path = join(OUT, `lab-${name}-${width}.png`);
  await page.screenshot({ path, fullPage: true });
  console.log(`  screenshot ${path}`);
};
const step = (s) => console.log(`\n» ${s}`);
const T = 90_000;

/** Waits until an enabled button's text matches `re`. */
const enabled = (re) =>
  page.waitForFunction(
    (src) => [...document.querySelectorAll("button")].some((b) => new RegExp(src).test(b.textContent?.trim() ?? "") && !b.disabled),
    re.source,
    { timeout: T },
  );
/** Sets the leverage ruler (a native range input) the way a drag would. */
const setRange = (locator, value) =>
  locator.evaluate((el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, String(v));
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
/** The row's equity / P&L / liquidation columns, on one line. */
const summary = async (card) => (await card.locator("dl").first().innerText()).replace(/\s+/g, " ");

let crashed = false;
try {
  console.log(`Dev key wallet ${user}`);

  step("Faucet: mint LAB");
  await page.goto(`${BASE}/faucet`, { waitUntil: "networkidle" });
  const labRow = page.locator("li", { has: page.getByText("LAB", { exact: true }) });
  await labRow.getByRole("button", { name: /^Get .*LAB$/ }).click({ timeout: T });
  await labRow.getByText("Minted").waitFor({ timeout: T });
  await shot("1-faucet");

  step(`Trade: open 3x LAB with ${equity} LAB`);
  await page.goto(`${BASE}/?m=LAB`, { waitUntil: "networkidle" });
  const picker = page.getByRole("button", { name: /^Deposit token: / });
  if (!(await picker.getAttribute("aria-label")).endsWith("LAB")) {
    await picker.click();
    await page.getByRole("listbox", { name: "Deposit token" }).getByRole("option").filter({ hasText: "LAB" }).getByRole("button").click();
  }
  await page.getByLabel("Amount of LAB").fill(equity);
  await setRange(page.getByRole("slider", { name: "Leverage" }), 3);
  const open3 = /^(Open 3× long|Increase to 3\.00×)$/;
  await enabled(open3);
  await shot("2-trade-preview");
  await page.getByRole("button", { name: open3 }).click();
  await page.getByText(/LAB (long open|now at)/).waitFor({ timeout: T });
  await shot("3-trade-opened");

  step("Portfolio: healthy LAB position");
  await page.getByRole("link", { name: "View position" }).click();
  await page.waitForURL(/portfolio/);
  const card = page.getByRole("article", { name: "LAB position" });
  await card.waitFor({ timeout: T });
  console.log("  leverage:", await card.locator(":is(h2, h3) + span").innerText(), "|", await summary(card));
  await shot("4-portfolio-healthy");

  step("Crash LAB 0.5% below the liquidation price");
  crashed = true;
  lab("lab:price", "liq", user, "50");
  // The app polls snapshots every 15s; reload to see it immediately.
  await page.reload({ waitUntil: "networkidle" });
  await card.getByText("Can be liquidated now").waitFor({ timeout: T });
  console.log("  ", await summary(card));
  await shot("5-portfolio-liquidatable");

  if (doLiquidate) {
    step("Liquidate the whole debt");
    lab("lab:liquidate", user);
    await page.reload({ waitUntil: "networkidle" });
    await card.getByText("Can be liquidated now").waitFor({ state: "detached", timeout: T });
    console.log("  after:", await summary(card));
    await shot("6-portfolio-liquidated");
  }
  console.log("\nLAB E2E PASSED");
} catch (e) {
  console.error("\nLAB E2E FAILED:", e.message);
  await shot("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  if (crashed && !args.includes("--keep-price")) {
    step("Reset LAB to $100");
    try {
      lab("lab:price", "reset");
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
  }
  console.log(problems.length ? `\n${problems.length} console problems:\n${problems.join("\n")}` : "\nNo console errors.");
  await browser.close();
}
