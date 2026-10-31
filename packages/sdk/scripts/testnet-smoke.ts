/**
 * Live smoke test on Robinhood Chain Testnet: faucet NVDA → approve → sign Morpho authorization → open 2x in one
 * bundle → close back to NVDA. Uses SMOKE_PK (falls back to DEPLOYER_PK) from the environment; never logs it.
 *
 *   set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk smoke:testnet
 */
import { createPublicClient, createWalletClient, encodeFunctionData, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  authorizationTypedData,
  buildDeleverageBundle,
  buildOpenBundle,
  encodeMulticall,
  estimateBundleGas,
  getDeployment,
  getMarket,
  planClose,
  planIncrease,
  positionMetrics,
  readMarketSnapshot,
  requirePrice,
  readPosition,
  readWallet,
  robinhoodTestnet,
  marketQuoter,
  tokenAbi,
  type SignedAuthorization,
} from "../src";
import { testnetTransport } from "./testnet-rpc";

const pk = (process.env.SMOKE_PK ?? process.env.DEPLOYER_PK) as Hex | undefined;
if (!pk) throw new Error("Set SMOKE_PK or DEPLOYER_PK");
const account = privateKeyToAccount(pk);
const transport = testnetTransport();
const client = createPublicClient({ chain: robinhoodTestnet, transport, pollingInterval: 500 }) as PublicClient;
const wallet = createWalletClient({ chain: robinhoodTestnet, transport, account });

const d = getDeployment(robinhoodTestnet.id);
const market = getMarket(d, process.env.SMOKE_MARKET ?? "NVDA");
const quoter = marketQuoter(client, d);
const explorer = robinhoodTestnet.blockExplorers.default.url;

async function send(label: string, to: Hex, data: Hex, gas?: bigint) {
  const hash = await wallet.sendTransaction({ to, data, gas });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${label}  gas ${r.gasUsed}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
}

const fmt = (x: bigint, dec: number) => (Number(x) / 10 ** dec).toLocaleString(undefined, { maximumFractionDigits: 4 });

console.log(`Skate smoke test on ${robinhoodTestnet.name} as ${account.address}, market ${market.symbol}`);

let w = await readWallet(client, d, market, account.address);
const equity = 10n ** BigInt(market.collateral.decimals); // 1 whole token
if (w.collateralBalance < equity) {
  await send(`faucet ${market.symbol}`, market.collateral.address, encodeFunctionData({ abi: tokenAbi, functionName: "faucet" }));
}
if (w.collateralAllowance < equity) {
  await send(
    `approve ${market.symbol} → GeneralAdapter1`,
    market.collateral.address,
    encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [d.generalAdapter1, equity] }),
  );
}
w = await readWallet(client, d, market, account.address);

let authorization: SignedAuthorization | undefined;
if (!w.adapterAuthorized) {
  const message = {
    authorizer: account.address,
    authorized: d.generalAdapter1,
    isAuthorized: true,
    nonce: w.morphoNonce,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 1800),
  };
  const sig = await wallet.signTypedData(authorizationTypedData({ chainId: d.chainId, morpho: d.morpho, ...message }));
  authorization = {
    authorization: message,
    signature: { r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130, 132), 16) },
  };
  console.log("✓ signed Morpho authorization (rides inside the bundle)");
}

let snap = requirePrice(await readMarketSnapshot(client, d, market));
console.log(
  `  ${market.symbol} $${snap.priceUsd.toFixed(2)}  borrow APY ${(snap.borrowApy * 100).toFixed(2)}%  ` +
    `liquidity ${fmt(snap.liquidity, 6)} USDG  stale=${snap.priceStale}`,
);
let pos = await readPosition(client, d, snap, account.address);
const open = await planIncrease({ snap, position: pos, addCollateral: equity, targetLeverage: 2, quoter });
const ctx = { deployment: d, market, user: account.address };
const openBundle = buildOpenBundle(ctx, { ...open.args, authorization });
await send(
  "open 2x (one bundle)",
  d.bundler3,
  encodeMulticall(openBundle),
  await estimateBundleGas(client, account.address, d.bundler3, openBundle),
);

snap = requirePrice(await readMarketSnapshot(client, d, market));
pos = await readPosition(client, d, snap, account.address);
const m = positionMetrics(market, pos, snap.oraclePrice);
console.log(
  `  position: ${fmt(pos.collateral, market.collateral.decimals)} ${market.symbol}, debt ${fmt(pos.debt, 6)} USDG, ` +
    `leverage ${m.leverage.toFixed(3)}x, liq $${m.liquidationPrice?.toFixed(2)}, health ${m.healthFactor.toFixed(2)}`,
);

const close = await planClose({ snap, position: pos, receive: "collateral", quoter });
const closeBundle = buildDeleverageBundle(ctx, close.args);
await send(
  "close to collateral (one bundle)",
  d.bundler3,
  encodeMulticall(closeBundle),
  await estimateBundleGas(client, account.address, d.bundler3, closeBundle),
);
snap = requirePrice(await readMarketSnapshot(client, d, market));
pos = await readPosition(client, d, snap, account.address);
console.log(`  after close: collateral ${pos.collateral}, borrowShares ${pos.borrowShares}`);
if (pos.collateral !== 0n || pos.borrowShares !== 0n) throw new Error("position not fully closed");
console.log("Smoke test passed.");
