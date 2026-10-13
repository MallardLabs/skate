// Screenshot /activity for any address on Robinhood Chain Testnet, read-only: a stub window.ethereum reports `address`
// and forwards every read to the public RPC (nothing can be signed).
// Prereq: `pnpm build && pnpm preview --port 4179 --strictPort` (or a dev server; pass its URL as BASE).
// Usage: node e2e/activity.mjs <address> <out.png> [light|dark] [width] [BASE]
import { chromium } from "playwright";
const [addr, out, theme = "dark", w = "1280", BASE = "http://localhost:4179"] = process.argv.slice(2);
const width = Number(w);
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width, height: 900 } });
await ctx.addInitScript(([a, t]) => {
  localStorage.setItem("skate.theme", t);
  const rpc = "https://rpc.testnet.chain.robinhood.com";
  const listeners = {};
  window.ethereum = {
    isMetaMask: false,
    on: (e, f) => ((listeners[e] ??= []).push(f)),
    removeListener: () => {},
    async request({ method, params }) {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [a];
      if (method === "eth_chainId") return "0xb626";
      if (method === "wallet_switchEthereumChain" || method === "wallet_requestPermissions") return null;
      const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j.error) throw j.error;
      return j.result;
    },
  };
}, [addr, theme]);
const page = await ctx.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(e.message));
await page.goto(`${BASE}/activity`);
await page.waitForTimeout(2500);
if (await page.getByRole("button", { name: "Connect", exact: true }).isVisible()) {
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("dialog", { name: "Connect wallet" }).getByText(/browser wallet/i).click();
}
await page.getByText(/^Opened |No activity yet/).first().waitFor({ timeout: 30000 });
await page.waitForTimeout(800);
await page.screenshot({ path: out, fullPage: true });
console.log("saved", out, problems.length ? problems : "no page errors");
await browser.close();
