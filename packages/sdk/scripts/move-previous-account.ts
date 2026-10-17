/**
 * Move a wallet's positions from its skate9 account on the previous version into its current one, with no swap: the
 * same steps as Portfolio's Move button. Creates the new account if needed, lets the old account hand its positions
 * over (authorizeSuccessor, settling skate9's fee on every market and ending chunk orders), then moves each market in
 * its own transaction. Uses MOVE_PK (the wallet's key); never logs it.
 *
 *   set -a; . contracts/.env.demo; set +a; MOVE_PK=$DEMO_PK pnpm --filter @skate/sdk exec tsx scripts/move-previous-account.ts
 */
import { createPublicClient, createWalletClient, encodeFunctionData, http, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  accountFactoryAbi,
  accountMigrateTx,
  authorizeSuccessorTx,
  getDeployment,
  morphoAbi,
  positionMetrics,
  readHolder,
  readMarketSnapshot,
  readPosition,
  readPreviousAccount,
  robinhoodTestnet,
  type TxRequest,
} from "../src";

const pk = process.env.MOVE_PK as Hex | undefined;
if (!pk) throw new Error("Set MOVE_PK");
const signer = privateKeyToAccount(pk);
const transport = http(process.env.RH_TESTNET_RPC_URL ?? robinhoodTestnet.rpcUrls.default.http[0]);
const client = createPublicClient({ chain: robinhoodTestnet, transport, pollingInterval: 500 }) as PublicClient;
const wallet = createWalletClient({ chain: robinhoodTestnet, transport, account: signer });
const d = getDeployment(robinhoodTestnet.id);
const explorer = robinhoodTestnet.blockExplorers.default.url;

async function send(label: string, tx: TxRequest) {
  const gas = ((await client.estimateGas({ account: signer.address, to: tx.to, data: tx.data })) * 13n) / 10n;
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${label}  gas ${r.gasUsed}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
}

const previous = await readPreviousAccount(client, d, signer.address);
if (!previous) throw new Error("No account on the previous skate9 version");
const holder = await readHolder(client, d, signer.address);
if (holder.kind !== "account") throw new Error("No skate9 accounts on this deployment");
console.log(`Moving ${signer.address}'s positions from ${previous} into ${holder.address}`);

const snaps = await Promise.all(d.markets.map((m) => readMarketSnapshot(client, d, m)));
const held = [];
for (const snap of snaps) {
  const p = await readPosition(client, d, snap, previous);
  if (p.collateral > 0n || p.borrowShares > 0n) held.push({ snap, p });
}
if (held.length === 0) throw new Error("Nothing to move");

if (!holder.deployed) {
  await send("create the new account", {
    to: d.accounts!.factory,
    data: encodeFunctionData({ abi: accountFactoryAbi, functionName: "createAccount", args: [signer.address] }),
  });
}
const allowed = await client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "isAuthorized", args: [previous, holder.address] });
if (!allowed) await send("old account hands over", authorizeSuccessorTx(previous, holder.address, d.markets));

for (const { snap, p } of held) {
  const m = positionMetrics(snap.market, p, snap.oraclePrice);
  const tx = accountMigrateTx({ deployment: d, market: snap.market, account: { ...holder, deployed: true } }, previous);
  await send(`${snap.market.symbol} ${m.leverage.toFixed(2)}x, $${(Number(m.collateralValue) / 1e6).toFixed(0)} of collateral`, tx);
}

for (const snap of snaps) {
  const [inOld, inNew] = await Promise.all([readPosition(client, d, snap, previous), readPosition(client, d, snap, holder.address)]);
  if (inOld.collateral === 0n && inNew.collateral === 0n) continue;
  const m = positionMetrics(snap.market, inNew, snap.oraclePrice);
  console.log(`  ${snap.market.symbol}: new account ${m.leverage.toFixed(2)}x ($${(Number(m.equity) / 1e6).toFixed(0)} equity), old account ${inOld.collateral > 0n ? "still holds some" : "empty"}`);
}
