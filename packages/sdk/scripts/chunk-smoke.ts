/**
 * Live smoke test of chunk orders on Robinhood Chain Testnet: plan a USDG open big enough to chunk, send it (first
 * chunk now, the rest left to the keeper), then watch the deployed worker fill the rest, and check skate9's fee across
 * the chunks (FeeCharged) against the plan. Uses SMOKE_PK (falls back to
 * DEPLOYER_PK); never logs it. SMOKE_USDG sets the deposit (default 20,000), SMOKE_LEV the leverage (default 3).
 *
 *   set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk exec tsx scripts/chunk-smoke.ts
 */
import { createPublicClient, createWalletClient, encodeFunctionData, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  accountOpenChunkedTx,
  getDeployment,
  getMarket,
  planChunks,
  positionMetrics,
  readHolder,
  readMarketSnapshot,
  requirePrice,
  readOrders,
  readPosition,
  readWallet,
  robinhoodTestnet,
  tokenAbi,
  marketQuoter,
  type TxRequest,
  accountAbi,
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
const fmt = (x: bigint, dec: number) => (Number(x) / 10 ** dec).toLocaleString(undefined, { maximumFractionDigits: 4 });

async function send(label: string, tx: TxRequest) {
  const gas = ((await client.estimateGas({ account: signer.address, to: tx.to, data: tx.data })) * 13n) / 10n;
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, gas });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${label}  gas ${r.gasUsed}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
}

const deposit = BigInt(process.env.SMOKE_USDG ?? "20000") * 10n ** 6n;
const lev = Number(process.env.SMOKE_LEV ?? "3");
const holder = await readHolder(client, d, signer.address);
if (holder.kind !== "account") throw new Error("No skate9 accounts on this deployment");
const w = await readWallet(client, d, market, signer.address, holder.address);
if (w.loanBalance < deposit) throw new Error(`Need ${fmt(deposit, 6)} USDG, have ${fmt(w.loanBalance, 6)}`);
if (w.loanAllowance < deposit) {
  await send("approve USDG → account", {
    to: d.usdg,
    data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [holder.address, deposit] }),
  });
}

const snap = requirePrice(await readMarketSnapshot(client, d, market));
const position = await readPosition(client, d, snap, holder.address);
const plan = await planChunks({ snap, position, addLoan: deposit, targetLeverage: lev, quoter, tradeFeeBps: snap.tradeFeeBps });
if (!plan) throw new Error("Nothing to buy");
console.log(
  `${fmt(deposit, 6)} USDG at ${lev}x: ${plan.chunks} chunks, one trade ${plan.singleDeviationBps} bps under the oracle, a chunk ${plan.chunkDeviationBps} bps; saves ~${fmt(plan.saving, 6)} USDG${plan.singleRefused ? " (one trade refused)" : ""}`,
);
console.log(`skate9 fee across the chunks: ${fmt(plan.skateFee, 6)} USDG (${snap.tradeFeeBps} bps of what each puts in)`);
const fromBlock = await client.getBlockNumber();
await send(`open in ${plan.chunks} chunks (first chunk now)`, accountOpenChunkedTx({ deployment: d, market, account: holder }, plan));

// Watch the keeper fill the rest.
const started = Date.now();
for (;;) {
  const orders = await readOrders(client, d, holder.address);
  const o = orders.find((x) => x.market.symbol === market.symbol);
  const s = requirePrice(await readMarketSnapshot(client, d, market));
  const p = await readPosition(client, d, s, holder.address);
  const lv = positionMetrics(market, p, s.oraclePrice).leverage;
  const t = Math.round((Date.now() - started) / 1000);
  if (!o) {
    console.log(`done after ${t}s: ${fmt(p.collateral, market.collateral.decimals)} ${market.symbol}, owes ${fmt(p.debt, 6)} USDG, ${lv.toFixed(2)}x`);
    const event = accountAbi.find((x) => x.type === "event" && x.name === "FeeCharged")!;
    const logs = await client.getLogs({ address: holder.address, event, fromBlock } as never);
    const charged = (logs as unknown as { args: { amount: bigint } }[]).reduce((s, l) => s + l.args.amount, 0n);
    console.log(`  skate9 fee charged: ${fmt(charged, 6)} USDG in ${logs.length} fills; plan ${fmt(plan.skateFee, 6)}`);
    // Each chunk rounds its own fee down, so the total can sit an atom or so per chunk off the plan.
    const gap = plan.skateFee > charged ? plan.skateFee - charged : charged - plan.skateFee;
    if (gap > BigInt(plan.chunks) + 1n) throw new Error("fees across the chunks don't match the plan");
    break;
  }
  console.log(`${t}s: ${o.chunksTotal - o.chunksLeft}/${o.chunksTotal} filled, ${lv.toFixed(2)}x, pool ${s.poolDeviationBps} bps off`);
  if (t > 15 * 60) throw new Error("Order still open after 15 minutes");
  await new Promise((r) => setTimeout(r, 20_000));
}
