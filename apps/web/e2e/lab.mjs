// Liquidation lab in the browser, on Robinhood Chain testnet with the dev-only "Dev key" wallet:
// faucet LAB -> open 3x on /multiply/LAB -> /positions -> crash LAB just below the liquidation price (lab:price) ->
// health meter goes red ("Liquidatable") -> optionally liquidate (lab:liquidate) -> reset LAB to $100.
// Prereqs: SKATE_DEV_WALLET_PK (a funded throwaway) in apps/web/.env.lab.local, `pnpm dev:lab` on :5173, and the
// deployer's env loaded for the price/liquidate helpers: set -a; . contracts/.env; set +a
// Usage: node e2e/lab.mjs [--base http://localhost:5173] [--liquidate] [--equity 10] [--theme light] [--width 1440]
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
const theme = opt("--theme", "light");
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
const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
await ctx.addInitScript((t) => {
  localStorage.setItem("skate.theme", t);
  localStorage.setItem("skate.devkey.connected", "1");
}, theme);
const page = await ctx.newPage();
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));

const shot = async (name) => {
  await page.addStyleTag({ content: "header{position:relative!important} #root>div{position:relative} nav.fixed{position:absolute!important}" });
  const path = join(OUT, `lab-${name}-${width}-${theme}.png`);
  await page.screenshot({ path, fullPage: true });
  console.log(`  screenshot ${path}`);
};
const step = (s) => console.log(`\n» ${s}`);
const T = 90_000;
const meterText = (card) => card.getByRole("meter", { name: "Distance to liquidation" }).getAttribute("aria-valuetext");

let crashed = false;
try {
  console.log(`Dev key wallet ${user}`);

  step("Faucet: mint LAB");
  await page.goto(`${BASE}/faucet`, { waitUntil: "networkidle" });
  const labRow = page.locator("li", { has: page.getByText("Liquidation Lab (mock)") });
  await labRow.getByRole("button", { name: /^Get .*LAB/ }).click({ timeout: T });
  await labRow.getByText(/Minted/).waitFor({ timeout: T });
  console.log("  minted:", await labRow.getByText(/Minted/).innerText());
  await shot("1-faucet");

  step(`Multiply: open 3x LAB with ${equity} LAB`);
  await page.goto(`${BASE}/multiply/LAB`, { waitUntil: "networkidle" });
  await page.getByLabel("Amount of LAB").fill(equity);
  await page.getByRole("button", { name: "3×", exact: true }).click();
  const open3 = /^(Open 3\.00× long|Increase to 3\.00×)$/;
  await page.waitForFunction(
    (src) => [...document.querySelectorAll("button")].some((b) => new RegExp(src).test(b.textContent?.trim() ?? "") && !b.disabled),
    open3.source,
    { timeout: T },
  );
  await shot("2-multiply-preview");
  await page.getByRole("button", { name: open3 }).click();
  await page.getByText(/position is open/).waitFor({ timeout: T });
  await shot("3-multiply-opened");

  step("Positions: healthy LAB position");
  await page.getByRole("link", { name: "View position" }).click();
  await page.waitForURL(/positions/);
  const card = page.getByRole("article", { name: "LAB position" });
  await card.waitFor({ timeout: T });
  console.log("  leverage:", await card.locator(".text-5xl").innerText(), "| meter:", await meterText(card));
  await shot("4-positions-healthy");

  step("Crash LAB 0.5% below the liquidation price");
  crashed = true;
  lab("lab:price", "liq", user, "50");
  // The app polls snapshots every 15s; reload to see it immediately.
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForFunction(
    () => /^Liquidatable/.test(document.querySelector('article[aria-label="LAB position"] [role="meter"]')?.getAttribute("aria-valuetext") ?? ""),
    null,
    { timeout: T },
  );
  console.log("  meter:", await meterText(card));
  await shot("5-positions-liquidatable");

  if (doLiquidate) {
    step("Liquidate the whole debt");
    lab("lab:liquidate", user);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForFunction(
      () => document.querySelector('article[aria-label="LAB position"] [role="meter"]')?.getAttribute("aria-valuetext") === "No debt",
      null,
      { timeout: T },
    );
    console.log("  meter:", await meterText(card));
    await shot("6-positions-liquidated");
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
