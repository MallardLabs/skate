/**
 * Live smoke test of skate9 accounts on Robinhood Chain Testnet: faucet → approve the (maybe undeployed) account →
 * open 2x through it (deploying it on the first run) → close back to the collateral, checking skate9's fee on each
 * trade against the fee recipient's balances. Uses SMOKE_PK (falls back to DEPLOYER_PK) from the environment; never
 * logs it.
 *
 *   set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk exec tsx scripts/account-smoke.ts
 */
import { createPublicClient, createWalletClient, encodeFunctionData, http, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  accountOpenTx,
  accountFactoryAbi,
  accountReduceTx,
  getDeployment,
  getMarket,
  planClose,
  planIncrease,
  positionMetrics,
  readHolder,
  readMarketSnapshot,
  readPosition,
  readWallet,
  robinhoodTestnet,
  tokenAbi,
  uniswapQuoter,
  type AccountHolder,
  type TxRequest,
} from "../src";

const pk = (process.env.SMOKE_PK ?? process.env.DEPLOYER_PK) as Hex | undefined;
if (!pk) throw new Error("Set SMOKE_PK or DEPLOYER_PK");
const signer = privateKeyToAccount(pk);
const transport = http(process.env.RH_TESTNET_RPC_URL ?? robinhoodTestnet.rpcUrls.default.http[0]);
const client = createPublicClient({ chain: robinhoodTestnet, transport, pollingInterval: 500 }) as PublicClient;
const wallet = createWalletClient({ chain: robinhoodTestnet, transport, account: signer });

const d = getDeployment(robinhoodTestnet.id);
const market = getMarket(d, process.env.SMOKE_MARKET ?? "NVDA");
const quoter = uniswapQuoter(client, d);
const explorer = robinhoodTestnet.blockExplorers.default.url;

async function send(label: string, tx: TxRequest) {
  const gas = ((await client.estimateGas({ account: signer.address, to: tx.to, data: tx.data })) * 13n) / 10n;
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${label}  gas ${r.gasUsed}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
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

// skate9's fee lands at the factory's fee recipient: compare its balances before and after each trade.
const recipient = (await client.readContract({ address: d.accounts!.factory, abi: accountFactoryAbi, functionName: "feeRecipient" })) as Address;
const balances = async () =>
  Promise.all(
    [market.loan.address, market.collateral.address].map(
      (token) => client.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [recipient] }) as Promise<bigint>,
    ),
  );
function checkFee(label: string, before: bigint[], after: bigint[], usdg: bigint, asset = 0n) {
  const got = [after[0]! - before[0]!, after[1]! - before[1]!];
  console.log(`  skate9 fee on ${label}: ${fmt(got[0]!, 6)} USDG, ${fmt(got[1]!, market.collateral.decimals)} ${market.symbol}`);
  if (got[0] !== usdg || got[1] !== asset) throw new Error(`fee on ${label}: expected ${usdg} USDG and ${asset} ${market.symbol}`);
}

// Open 2x through the account.
let snap = await readMarketSnapshot(client, d, market);
let pos = await readPosition(client, d, snap, holder.address);
const tradeFeeBps = snap.tradeFeeBps;
const open = await planIncrease({ snap, position: pos, addCollateral: equity, targetLeverage: 2, quoter, tradeFeeBps });
console.log(`skate9 fee on ${market.symbol}: ${tradeFeeBps} bps a trade; plan's open fee ${fmt(open.preview.skateFee ?? 0n, 6)} USDG`);
let fees0 = await balances();
await send(
  holder.deployed ? "open 2x through the account" : "deploy the account and open 2x (one transaction)",
  accountOpenTx({ deployment: d, market, account: holder }, open.args, open.preview.maxLossBps),
);
checkFee("the open", fees0, await balances(), open.preview.skateFee ?? 0n);

const account: AccountHolder = { ...holder, deployed: true };
snap = await readMarketSnapshot(client, d, market);
pos = await readPosition(client, d, snap, account.address);
const walletPos = await readPosition(client, d, snap, signer.address);
const m = positionMetrics(market, pos, snap.oraclePrice);
console.log(`  account holds ${fmt(pos.collateral, market.collateral.decimals)} ${market.symbol}, owes ${fmt(pos.debt, 6)} USDG, ${m.leverage.toFixed(2)}x`);
console.log(`  wallet's own Morpho position in ${market.symbol}: ${fmt(walletPos.collateral, market.collateral.decimals)} (untouched)`);

// Close back to the collateral: the sale pays the fee on what it brings back, the rest pays it in the asset.
const close = await planClose({ snap, position: pos, receive: "collateral", quoter, tradeFeeBps });
fees0 = await balances();
await send("close to collateral through the account", accountReduceTx({ deployment: d, market, account }, close.args, close.preview.maxLossBps));
const fees1 = await balances();
const usdgFee = fees1[0]! - fees0[0]!;
const assetFee = fees1[1]! - fees0[1]!;
console.log(`  skate9 fee on the close: ${fmt(usdgFee, 6)} USDG, ${fmt(assetFee, market.collateral.decimals)} ${market.symbol}; plan ${fmt(close.preview.skateFee ?? 0n, 6)} USDG`);
if (tradeFeeBps > 0 && (usdgFee === 0n || assetFee === 0n)) throw new Error("the close didn't pay both fees");

snap = await readMarketSnapshot(client, d, market);
pos = await readPosition(client, d, snap, account.address);
w = await readWallet(client, d, market, signer.address, account.address);
console.log(`  account position after close: ${fmt(pos.collateral, market.collateral.decimals)} ${market.symbol}, ${fmt(pos.debt, 6)} USDG`);
console.log(`  wallet now holds ${fmt(w.collateralBalance, market.collateral.decimals)} ${market.symbol}`);
