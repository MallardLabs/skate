// End-to-end on anvil with the mock "Anvil dev account #2" wallet:
// faucet NVDA -> open 3x on Trade -> see it in Portfolio -> deleverage to 2x -> close; then the same from USDG on cbBTC.
// Prereqs: anvil on :8545 with Skate deployed, `pnpm dev:anvil` on :5173.
// Usage: node e2e/flow.mjs [--base http://localhost:5173] [--width 390]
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
const OUT = fileURLToPath(new URL("../screenshots/", import.meta.url));
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
await ctx.addInitScript(() => {
  localStorage.setItem("skate.anvil.connected", "1");
  // Skip the first-load intro and the onboarding tour.
  localStorage.setItem("skate9:onboarded", "1");
  sessionStorage.setItem("skate9:intro", "1");
});
const page = await ctx.newPage();
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));

const shot = (name) => page.screenshot({ path: join(OUT, `flow-${name}-${width}.png`), fullPage: true });
const step = (s) => console.log(`\n» ${s}`);
const T = 60_000;

/** Waits until an enabled button's text matches `re`. */
const enabled = (re) =>
  page.waitForFunction(
    (src) => [...document.querySelectorAll("button")].some((b) => new RegExp(src).test(b.textContent?.trim() ?? "") && !b.disabled),
    re.source,
    { timeout: T },
  );

/** Sets a leverage ruler (a native range input) the way a drag would. */
const setRange = (locator, value) =>
  locator.evaluate((el, v) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(el, String(v));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);

const mint = async (symbol) => {
  await page.goto(`${BASE}/faucet`, { waitUntil: "networkidle" });
  const row = page.locator("li", { has: page.getByText(symbol, { exact: true }) });
  await row.getByRole("button", { name: new RegExp(`^Get .*${symbol}$`) }).click({ timeout: T });
  await row.getByText("Minted").waitFor({ timeout: T });
};

/** Opens a long on Trade and follows "View position" to Portfolio. */
const open = async ({ symbol, deposit, amount, lev }) => {
  await page.goto(`${BASE}/?m=${symbol}`, { waitUntil: "networkidle" });
  const picker = page.getByRole("button", { name: /^Deposit token: / });
  if (!(await picker.getAttribute("aria-label")).endsWith(deposit)) {
    await picker.click();
    await page.getByRole("listbox", { name: "Deposit token" }).getByRole("option").filter({ hasText: deposit }).getByRole("button").click();
  }
  await page.getByLabel(`Amount of ${deposit}`).fill(amount);
  await setRange(page.getByRole("slider", { name: "Leverage" }), lev);
  const btn = new RegExp(`^(Open ${lev}× long|Increase to ${lev.toFixed(2)}×)$`);
  await enabled(btn);
  await shot(`${symbol}-preview`);
  await page.getByRole("button", { name: btn }).click();
  await page.getByText(new RegExp(`${symbol} (long open|now at)`)).waitFor({ timeout: T });
  await shot(`${symbol}-opened`);
  await page.getByRole("link", { name: "View position" }).click();
  await page.waitForURL(/portfolio/);
  const card = page.getByRole("article", { name: `${symbol} position` });
  await card.waitFor({ timeout: T });
  return card;
};

const leverageOf = async (card) => parseFloat(await card.locator(":is(h2, h3) + span").innerText());

/** Expands the row (if needed) and switches to a manage tab. */
const tab = async (card, symbol, name) => {
  const toggle = card.getByRole("button", { name: `Manage ${symbol}` });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await card.getByRole("radiogroup", { name: `Manage ${symbol}` }).locator("label", { hasText: name }).click();
};

const close = async (card, symbol, receive) => {
  await tab(card, symbol, "Close");
  if (receive) await card.getByRole("radiogroup", { name: "Receive" }).locator("label", { hasText: receive }).click();
  await enabled(/^Close position$/);
  await shot(`${symbol}-close-preview`);
  await card.getByRole("button", { name: "Close position" }).click();
  await page.getByText(`${symbol} position closed`).waitFor({ timeout: T });
  await card.waitFor({ state: "detached", timeout: T });
};

try {
  step("Faucet: mint NVDA");
  await mint("NVDA");
  await shot("faucet");

  step("Trade: open 3x NVDA with 10 NVDA");
  const card = await open({ symbol: "NVDA", deposit: "NVDA", amount: "10", lev: 3 });
  const lev1 = await leverageOf(card);
  console.log("  leverage:", lev1);
  if (Math.abs(lev1 - 3) > 0.05) throw new Error(`Expected ~3x, got ${lev1}`);
  await shot("portfolio");

  step("Portfolio: deleverage to 2x");
  await tab(card, "NVDA", "Leverage");
  await setRange(card.getByRole("slider", { name: "Target leverage" }), 2);
  await enabled(/^Reduce to 2\.00×$/);
  await shot("adjust-preview");
  await card.getByRole("button", { name: "Reduce to 2.00×" }).click();
  await card.getByText("Leverage set to 2.00×.").waitFor({ timeout: T });
  await page.waitForFunction(
    () => {
      const el = document.querySelector('article[aria-label="NVDA position"] :is(h2, h3) + span');
      return el && Math.abs(parseFloat(el.textContent ?? "0") - 2) < 0.05;
    },
    null,
    { timeout: T },
  );
  console.log("  leverage:", await leverageOf(card));
  await shot("adjusted");

  step("Portfolio: close to NVDA");
  await close(card, "NVDA");
  await shot("closed");
  console.log("  closed");

  step("USDG path: mint USDG, open 2x cbBTC from 1,000 USDG, close to USDG");
  await mint("USDG");
  const btc = await open({ symbol: "cbBTC", deposit: "USDG", amount: "1000", lev: 2 });
  console.log("  cbBTC leverage:", await leverageOf(btc));
  await close(btc, "cbBTC", "USDG");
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
