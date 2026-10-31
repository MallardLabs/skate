/**
 * Live smoke test of skate9 accounts on Robinhood Chain Testnet: faucet → approve the (maybe undeployed) account →
 * open 2x through it (deploying it on the first run) → close back to the collateral, checking the fee each trade
 * reports (FeeCharged) against the plan. Uses SMOKE_PK (falls back to DEPLOYER_PK) from the environment; never
 * logs it.
 *
 *   set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk exec tsx scripts/account-smoke.ts
 */
import { createPublicClient, createWalletClient, encodeFunctionData, parseEventLogs, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  accountOpenTx,
  accountAbi,
  accountReduceTx,
  getDeployment,
  getMarket,
  planClose,
  planIncrease,
  positionMetrics,
  readHolder,
  readMarketSnapshot,
  requirePrice,
  readPosition,
  readWallet,
  robinhoodTestnet,
  tokenAbi,
  marketQuoter,
  type AccountHolder,
  type TxRequest,
} from "../src";
import { testnetTransport } from "./testnet-rpc";

const pk = (process.env.SMOKE_PK ?? process.env.DEPLOYER_PK) as Hex | undefined;
if (!pk) throw new Error("Set SMOKE_PK or DEPLOYER_PK");
const signer = privateKeyToAccount(pk);
const transport = testnetTransport();
const client = createPublicClient({ chain: robinhoodTestnet, transport, pollingInterval: 500 }) as PublicClient;
const wallet = createWalletClient({ chain: robinhoodTestnet, transport, account: signer });

const d = getDeployment(robinhoodTestnet.id);
const market = getMarket(d, process.env.SMOKE_MARKET ?? "NVDA");
const quoter = marketQuoter(client, d);
const explorer = robinhoodTestnet.blockExplorers.default.url;

async function send(label: string, tx: TxRequest) {
  const gas = ((await client.estimateGas({ account: signer.address, to: tx.to, data: tx.data })) * 13n) / 10n;
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${label}  gas ${r.gasUsed}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
  return r;
}

const fmt = (x: bigint, dec: number) => (Number(x) / 10 ** dec).toLocaleString(undefined, { maximumFractionDigits: 4 });

const holder = await readHolder(client, d, signer.address);
if (holder.kind !== "account") throw new Error("This deployment has no skate9 accounts");
console.log(`skate9 account smoke test as ${signer.address}, account ${holder.address} (${holder.deployed ? "deployed" : "not deployed yet"})`);

const equity = 10n ** BigInt(market.collateral.decimals); // 1 whole token
let w = await readWallet(client, d, market, signer.address, holder.address);
if (w.collateralBalance < equity) {
  await send(`faucet ${market.symbol}`, { to: market.collateral.address, data: encodeFunctionData({ abi: tokenAbi, functionName: "faucet" }) });
}
if (w.collateralAllowance < equity) {
  await send(`approve ${market.symbol} → account`, {
    to: market.collateral.address,
    data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [holder.address, equity * 100n] }),
  });
}

/** skate9's fee a transaction reports (SkateAccount.FeeCharged), in USDG and in the asset. */
function feesIn(r: TransactionReceipt): [bigint, bigint] {
  const logs = parseEventLogs({ abi: accountAbi, eventName: "FeeCharged", logs: r.logs });
  const sum = (token: string) => logs.filter((l) => l.args.token.toLowerCase() === token.toLowerCase()).reduce((s, l) => s + l.args.amount, 0n);
  return [sum(market.loan.address), sum(market.collateral.address)];
}

// Open 2x through the account.
let snap = requirePrice(await readMarketSnapshot(client, d, market));
let pos = await readPosition(client, d, snap, holder.address);
const tradeFeeBps = snap.tradeFeeBps;
const open = await planIncrease({ snap, position: pos, addCollateral: equity, targetLeverage: 2, quoter, tradeFeeBps });
console.log(`skate9 fee on ${market.symbol}: ${tradeFeeBps} bps a trade; plan's open fee ${fmt(open.preview.skateFee ?? 0n, 6)} USDG`);
const opened = await send(
  holder.deployed ? "open 2x through the account" : "deploy the account and open 2x (one transaction)",
  accountOpenTx({ deployment: d, market, account: holder }, open.args, open.preview.maxLossBps),
);
const [openFee] = feesIn(opened);
console.log(`  skate9 fee on the open: ${fmt(openFee, 6)} USDG`);
if (openFee !== (open.preview.skateFee ?? 0n)) throw new Error(`fee on the open: expected ${open.preview.skateFee} USDG`);

const account: AccountHolder = { ...holder, deployed: true };
snap = requirePrice(await readMarketSnapshot(client, d, market));
pos = await readPosition(client, d, snap, account.address);
const walletPos = await readPosition(client, d, snap, signer.address);
const m = positionMetrics(market, pos, snap.oraclePrice);
console.log(`  account holds ${fmt(pos.collateral, market.collateral.decimals)} ${market.symbol}, owes ${fmt(pos.debt, 6)} USDG, ${m.leverage.toFixed(2)}x`);
console.log(`  wallet's own Morpho position in ${market.symbol}: ${fmt(walletPos.collateral, market.collateral.decimals)} (untouched)`);

// Close back to the collateral: the sale pays the fee on what it brings back, the rest pays it in the asset.
const close = await planClose({ snap, position: pos, receive: "collateral", quoter, tradeFeeBps });
const closed = await send("close to collateral through the account", accountReduceTx({ deployment: d, market, account }, close.args, close.preview.maxLossBps));
const [usdgFee, assetFee] = feesIn(closed);
console.log(`  skate9 fee on the close: ${fmt(usdgFee, 6)} USDG, ${fmt(assetFee, market.collateral.decimals)} ${market.symbol}; plan ${fmt(close.preview.skateFee ?? 0n, 6)} USDG`);
if (tradeFeeBps > 0 && (usdgFee === 0n || assetFee === 0n)) throw new Error("the close didn't pay both fees");

snap = requirePrice(await readMarketSnapshot(client, d, market));
pos = await readPosition(client, d, snap, account.address);
w = await readWallet(client, d, market, signer.address, account.address);
console.log(`  account position after close: ${fmt(pos.collateral, market.collateral.decimals)} ${market.symbol}, ${fmt(pos.debt, 6)} USDG`);
console.log(`  wallet now holds ${fmt(w.collateralBalance, market.collateral.decimals)} ${market.symbol}`);
