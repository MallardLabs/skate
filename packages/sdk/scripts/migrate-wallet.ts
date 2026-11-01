/**
 * Move a wallet's Morpho positions (opened before skate9 accounts) into its skate9 account, one market per
 * transaction, with no swap. The wallet signs a Morpho permission for its account and the matching revoke; the account
 * moves the position and hands the permission back in the same transaction. Uses MIGRATE_PK (the wallet's key); never
 * logs it. MIGRATE_MARKETS limits it to some markets (comma-separated symbols).
 *
 *   set -a; . contracts/.env.demo; set +a; MIGRATE_PK=$DEMO_PK pnpm --filter @skate/sdk exec tsx scripts/migrate-wallet.ts
 */
import { createPublicClient, createWalletClient, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  accountMigrateTx,
  authorizationTypedData,
  getDeployment,
  morphoAbi,
  positionMetrics,
  readHolder,
  readMarketSnapshot,
  requirePrice,
  readPosition,
  robinhoodTestnet,
  type AccountHolder,
  type SignedAuthorization,
} from "../src";
import { testnetTransport } from "./testnet-rpc";

const pk = process.env.MIGRATE_PK as Hex | undefined;
if (!pk) throw new Error("Set MIGRATE_PK");
const signer = privateKeyToAccount(pk);
const transport = testnetTransport();
const client = createPublicClient({ chain: robinhoodTestnet, transport, pollingInterval: 500 }) as PublicClient;
const wallet = createWalletClient({ chain: robinhoodTestnet, transport, account: signer });
const d = getDeployment(robinhoodTestnet.id);
const explorer = robinhoodTestnet.blockExplorers.default.url;
const only = process.env.MIGRATE_MARKETS?.split(",").map((s) => s.trim().toLowerCase());

async function sign(authorized: Hex, isAuthorized: boolean, nonce: bigint): Promise<SignedAuthorization> {
  const message = { authorizer: signer.address, authorized, isAuthorized, nonce, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600) };
  const sig = await signer.signTypedData(authorizationTypedData({ chainId: robinhoodTestnet.id, morpho: d.morpho, ...message }));
  const r = `0x${sig.slice(2, 66)}` as Hex;
  const s = `0x${sig.slice(66, 130)}` as Hex;
  const v = parseInt(sig.slice(130, 132), 16);
  return { authorization: message, signature: { v, r, s } };
}

let holder = await readHolder(client, d, signer.address);
if (holder.kind !== "account") throw new Error("No skate9 accounts on this deployment");
console.log(`Moving ${signer.address}'s positions into ${holder.address} (${holder.deployed ? "deployed" : "deployed by the first move"})`);

for (const market of d.markets) {
  if (only && !only.includes(market.symbol.toLowerCase())) continue;
  const snap = requirePrice(await readMarketSnapshot(client, d, market));
  const p = await readPosition(client, d, snap, signer.address);
  if (p.collateral === 0n && p.borrowShares === 0n) continue;
  const m = positionMetrics(market, p, snap.oraclePrice);
  const nonce = await client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "nonce", args: [signer.address] });
  const account = holder as AccountHolder;
  const tx = accountMigrateTx(
    { deployment: d, market, account },
    signer.address,
    await sign(account.address, true, nonce),
    await sign(account.address, false, nonce + 1n),
    snap.tradeFeeBps,
  );

  const gas = ((await client.estimateGas({ account: signer.address, to: tx.to, data: tx.data })) * 13n) / 10n;
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${market.symbol} ${m.leverage.toFixed(2)}x, $${(Number(m.collateralValue) / 1e6).toFixed(0)} of collateral  gas ${r.gasUsed}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${market.symbol} move reverted`);
  holder = { ...account, deployed: true };
}

for (const market of d.markets) {
  const snap = requirePrice(await readMarketSnapshot(client, d, market));
  const [inWallet, inAccount] = await Promise.all([readPosition(client, d, snap, signer.address), readPosition(client, d, snap, holder.address)]);
  if (inAccount.collateral === 0n && inWallet.collateral === 0n) continue;
  const m = positionMetrics(market, inAccount, snap.oraclePrice);
  console.log(`  ${market.symbol}: account ${m.leverage.toFixed(2)}x ($${(Number(m.equity) / 1e6).toFixed(0)} equity), wallet left ${inWallet.collateral > 0n ? "something" : "empty"}`);
}
const authorized = await client.readContract({ address: d.morpho, abi: morphoAbi, functionName: "isAuthorized", args: [signer.address, holder.address] });
console.log(`  account's permission over the wallet: ${authorized ? "still on" : "off"}`);
