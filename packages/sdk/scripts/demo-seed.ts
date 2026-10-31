/**
 * Seeds the demo-day wallet on Robinhood Chain Testnet with a believable portfolio, through the same bundles the app
 * sends: a 3x NVDA long (opened, then added to), a 2x cbBTC long from USDG, an MSTR long cut from 2.5x to 2x, and a 5x
 * syrupUSDG loop. Leaves spare USDG and NVDA for a live trade on stage. Markets that already hold a position are
 * skipped, so it's safe to re-run. Uses DEMO_PK from the environment; never logs it.
 *
 *   set -a; . contracts/.env.demo; set +a; pnpm --filter @skate/sdk demo:seed
 */
import { createPublicClient, createWalletClient, encodeFunctionData, maxUint256, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  authorizationTypedData,
  buildDeleverageBundle,
  buildOpenBundle,
  encodeMulticall,
  estimateBundleGas,
  getDeployment,
  getMarket,
  planDecrease,
  planIncrease,
  positionMetrics,
  readMarketSnapshot,
  requirePrice,
  readPosition,
  readWallet,
  robinhoodTestnet,
  tokenAbi,
  uniswapQuoter,
  type SignedAuthorization,
  type SkateMarket,
} from "../src";
import { testnetTransport } from "./testnet-rpc";

const pk = process.env.DEMO_PK as Hex | undefined;
if (!pk) throw new Error("Set DEMO_PK (set -a; . contracts/.env.demo; set +a)");
const account = privateKeyToAccount(pk);
const transport = testnetTransport();
const client = createPublicClient({ chain: robinhoodTestnet, transport, pollingInterval: 500 }) as PublicClient;
const wallet = createWalletClient({ chain: robinhoodTestnet, transport, account });
const d = getDeployment(robinhoodTestnet.id);
const quoter = uniswapQuoter(client, d);
const explorer = robinhoodTestnet.blockExplorers.default.url;

async function send(label: string, to: Hex, data: Hex, gas?: bigint) {
  const hash = await wallet.sendTransaction({ to, data, gas });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${label}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
}

const units = (n: number, decimals: number) => BigInt(Math.round(n * 10 ** Math.min(decimals, 6))) * 10n ** BigInt(Math.max(decimals - 6, 0));

/** Calls the token's faucet until the wallet holds `want`, then approves GeneralAdapter1 once. */
async function fund(token: { address: Hex; symbol: string }, want: bigint) {
  const read = (fn: "balanceOf" | "allowance", args: readonly Hex[]) =>
    client.readContract({ address: token.address, abi: tokenAbi, functionName: fn, args } as never) as Promise<bigint>;
  for (let i = 0; (await read("balanceOf", [account.address])) < want; i++) {
    if (i >= 10) throw new Error(`faucet ${token.symbol} isn't adding up`);
    await send(`faucet ${token.symbol}`, token.address, encodeFunctionData({ abi: tokenAbi, functionName: "faucet" }));
  }
  if ((await read("allowance", [account.address, d.generalAdapter1])) < want) {
    await send(
      `approve ${token.symbol}`,
      token.address,
      encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [d.generalAdapter1, maxUint256] }),
    );
  }
}

/** A Morpho authorization for GeneralAdapter1 the first time; it rides inside the bundle. */
async function authorizationFor(market: SkateMarket): Promise<SignedAuthorization | undefined> {
  const w = await readWallet(client, d, market, account.address);
  if (w.adapterAuthorized) return undefined;
  const message = {
    authorizer: account.address,
    authorized: d.generalAdapter1,
    isAuthorized: true,
    nonce: w.morphoNonce,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 1800),
  };
  const sig = await wallet.signTypedData(authorizationTypedData({ chainId: d.chainId, morpho: d.morpho, ...message }));
  return {
    authorization: message,
    signature: { r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130, 132), 16) },
  };
}

async function state(market: SkateMarket) {
  const snap = requirePrice(await readMarketSnapshot(client, d, market));
  const position = await readPosition(client, d, snap, account.address);
  return { snap, position };
}

async function increase(symbol: string, deposit: { collateral?: number; usdg?: number }, lev: number, label: string) {
  const market = getMarket(d, symbol);
  const { snap, position } = await state(market);
  const addCollateral = deposit.collateral ? units(deposit.collateral, market.collateral.decimals) : undefined;
  const addLoan = deposit.usdg ? units(deposit.usdg, 6) : undefined;
  const plan = await planIncrease({ snap, position, addCollateral, addLoan, targetLeverage: lev, quoter });
  const ctx = { deployment: d, market, user: account.address };
  const bundle = buildOpenBundle(ctx, { ...plan.args, authorization: await authorizationFor(market) });
  await send(label, d.bundler3, encodeMulticall(bundle), await estimateBundleGas(client, account.address, d.bundler3, bundle));
}

async function decrease(symbol: string, lev: number, label: string) {
  const market = getMarket(d, symbol);
  const { snap, position } = await state(market);
  const plan = await planDecrease({ snap, position, targetLeverage: lev, quoter });
  const bundle = buildDeleverageBundle({ deployment: d, market, user: account.address }, plan.args);
  await send(label, d.bundler3, encodeMulticall(bundle), await estimateBundleGas(client, account.address, d.bundler3, bundle));
}

const hasPosition = async (symbol: string) => (await state(getMarket(d, symbol))).position.collateral > 0n;

console.log(`Seeding the demo wallet ${account.address} on ${robinhoodTestnet.name}`);
const usdg = getMarket(d, "NVDA").loan;
const token = (s: string) => getMarket(d, s).collateral;

// Deposits plus spare for a live trade: 5,500 USDG into positions + ~5,000 spare; 12 NVDA + ~10 spare; 8 MSTR.
await fund(usdg, units(10_500, 6));
await fund(token("NVDA"), units(22, token("NVDA").decimals));
await fund(token("MSTR"), units(8, token("MSTR").decimals));

if (!(await hasPosition("NVDA"))) {
  await increase("NVDA", { collateral: 10 }, 3, "open 3x NVDA from 10 NVDA");
  await increase("NVDA", { collateral: 2 }, 3, "add 2 NVDA, keep 3x");
}
if (!(await hasPosition("cbBTC"))) await increase("cbBTC", { usdg: 2_500 }, 2, "open 2x cbBTC from 2,500 USDG");
if (!(await hasPosition("MSTR"))) {
  await increase("MSTR", { collateral: 8 }, 2.5, "open 2.5x MSTR from 8 MSTR");
  await decrease("MSTR", 2, "reduce MSTR to 2x");
}
if (!(await hasPosition("syrupUSDG"))) await increase("syrupUSDG", { usdg: 3_000 }, 5, "loop syrupUSDG 5x from 3,000 USDG");

console.log("\nPortfolio:");
for (const market of d.markets) {
  const { snap, position } = await state(market);
  if (position.collateral === 0n) continue;
  const m = positionMetrics(market, position, snap.oraclePrice);
  const equity = Number(m.equity) / 1e6;
  console.log(
    `  ${market.symbol.padEnd(9)} ${m.leverage.toFixed(2)}x  equity $${equity.toFixed(2)}  ` +
      `liq ${m.liquidationPrice === null ? "none" : `$${m.liquidationPrice.toFixed(4)}`}  health ${m.healthFactor.toFixed(2)}`,
  );
}
const w = await readWallet(client, d, getMarket(d, "NVDA"), account.address);
console.log(`  spare: ${(Number(w.loanBalance) / 1e6).toFixed(2)} USDG, ${(Number(w.collateralBalance) / 1e18).toFixed(2)} NVDA`);
