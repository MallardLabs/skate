/**
 * Live smoke test of account v12's move between markets on Robinhood Chain Testnet: open a small position through the
 * account on MOVE_FROM (a market key, default NVDA), then move it whole to MOVE_TO (default NVDA-galaxy), paying the
 * debt down from the wallet so it lands at MOVE_TARGET_LTV (default 0.35). Prints before and after, and checks what
 * the account reports (MarketMigrated). MOVE_FIT picks the fit (walletLoan, walletCollateral, sell, auto; default
 * walletLoan). Uses SMOKE_PK (falls back to DEPLOYER_PK) from the environment; never logs it. Runs once the
 * deployment's accounts are v12.
 *
 *   set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk exec tsx scripts/move-market-smoke.ts
 */
import { createPublicClient, createWalletClient, encodeFunctionData, parseEventLogs, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  accountAbi,
  accountMigrateMarketTx,
  accountOpenTx,
  getDeployment,
  getMarket,
  marketLabel,
  marketQuoter,
  planIncrease,
  planMoveMarket,
  readHolder,
  readMarketSnapshot,
  readPosition,
  readWallet,
  requirePrice,
  robinhoodTestnet,
  samePair,
  tokenAbi,
  type AccountHolder,
  type MoveFitChoice,
  type MoveSide,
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
if (!d.accounts || d.accounts.version < 12) throw new Error(`This deployment's accounts are v${d.accounts?.version ?? "none"}: moves between markets need v12`);
const from = getMarket(d, process.env.MOVE_FROM ?? "NVDA");
const to = getMarket(d, process.env.MOVE_TO ?? "NVDA-galaxy");
if (!samePair(from, to)) throw new Error(`${from.key} and ${to.key} don't take the same collateral and loan token`);
const targetLtv = BigInt(Math.round(Number(process.env.MOVE_TARGET_LTV ?? "0.35") * 1e6)) * 10n ** 12n;
const fit = (process.env.MOVE_FIT ?? "walletLoan") as MoveFitChoice;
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
const approve = (token: `0x${string}`, spender: `0x${string}`, amount: bigint): TxRequest => ({
  to: token,
  data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [spender, amount] }),
});
const show = (label: string, s: MoveSide) =>
  console.log(
    `  ${label} ${marketLabel(s.market)} (${(s.lltv * 100).toFixed(1)}% LLTV, ${(s.borrowApy * 100).toFixed(2)}% borrow): ` +
      `${fmt(s.collateral, s.market.collateral.decimals)} ${s.market.symbol}, owes ${fmt(s.debt, s.market.loan.decimals)} ${s.market.loan.symbol}` +
      (s.metrics ? `, LTV ${(s.metrics.ltv * 100).toFixed(2)}%, health ${s.metrics.healthFactor.toFixed(3)}, liquidation $${s.metrics.liquidationPrice?.toFixed(2) ?? "none"}` : ""),
  );

const holder = await readHolder(client, d, signer.address);
if (holder.kind !== "account") throw new Error("This deployment has no skate9 accounts");
console.log(`skate9 move smoke test as ${signer.address}, account ${holder.address}: ${from.key} -> ${to.key}`);

// 1. A small position on `from`, 2x on one token.
const equity = 10n ** BigInt(from.collateral.decimals);
let w = await readWallet(client, d, from, signer.address, holder.address);
if (w.collateralBalance < equity) {
  await send(`faucet ${from.symbol}`, { to: from.collateral.address, data: encodeFunctionData({ abi: tokenAbi, functionName: "faucet" }) });
}
if (w.collateralAllowance < equity) await send(`approve ${from.symbol} -> account`, approve(from.collateral.address, holder.address, equity * 100n));
let fromSnap = requirePrice(await readMarketSnapshot(client, d, from));
let pos = await readPosition(client, d, fromSnap, holder.address);
const open = await planIncrease({ snap: fromSnap, position: pos, addCollateral: equity, targetLeverage: 2, quoter, tradeFeeBps: fromSnap.tradeFeeBps });
await send(`open 2x on ${from.key}`, accountOpenTx({ deployment: d, market: from, account: holder }, open.args, open.preview.maxLossBps));
const account: AccountHolder = { ...holder, deployed: true };

// 2. Plan the move, paying down from the wallet.
fromSnap = requirePrice(await readMarketSnapshot(client, d, from));
const toSnap = await readMarketSnapshot(client, d, to);
pos = await readPosition(client, d, fromSnap, account.address);
// The account's own position on `to`, if any: the move merges into it.
const existing = await readPosition(client, d, toSnap, account.address);
w = await readWallet(client, d, to, signer.address, account.address);
const plan = await planMoveMarket({
  from: fromSnap,
  to: toSnap,
  position: pos,
  source: "account",
  existing,
  targetLtv,
  fit,
  wallet: { loan: w.loanBalance, collateral: w.collateralBalance },
  quoter,
});
console.log(`Plan: fit ${plan.fit}, target LTV ${(Number(plan.targetLtv) / 1e16).toFixed(2)}%, ceiling ${(Number(plan.args.maxLtv) / 1e16).toFixed(2)}%`);
show("before", plan.before);
if (plan.existing) show("there ", plan.existing);
show("after ", plan.after);
console.log(
  `  pulls ${fmt(plan.args.pullLoan, to.loan.decimals)} ${to.loan.symbol} and ${fmt(plan.args.pullCollateral, to.collateral.decimals)} ${to.symbol}, ` +
    `sells ${fmt(plan.args.sell, to.collateral.decimals)} ${to.symbol}; fees ${plan.fees.total === null ? "unpriced" : `${fmt(plan.fees.total, to.loan.decimals)} ${to.loan.symbol}`}`,
);
if (plan.blocked) throw new Error(`The move can't go now: ${plan.blocked}`);

// 3. Approve what it pulls, then move.
for (const a of plan.approvals) {
  const token = a.token.toLowerCase() === to.loan.address.toLowerCase() ? to.loan : to.collateral;
  const allowance = token === to.loan ? w.loanAllowance : w.collateralAllowance;
  if (allowance < a.amount) await send(`approve ${token.symbol} -> account`, approve(a.token, account.address, a.amount));
}
const moved = await send(
  `move ${from.key} -> ${to.key}`,
  accountMigrateMarketTx({ deployment: d, account, from, to }, plan.args, { source: account.address }),
);
const [event] = parseEventLogs({ abi: accountAbi, eventName: "MarketMigrated", logs: moved.logs });
if (!event) throw new Error("The move reported no MarketMigrated");
const e = event.args;
console.log(
  `  reported: ${fmt(e.collateral, from.collateral.decimals)} ${from.symbol} and ${fmt(e.debt, from.loan.decimals)} ${from.loan.symbol} off ${from.key}; ` +
    `sold ${fmt(e.collateralSold, from.collateral.decimals)} for ${fmt(e.loanReceived, from.loan.decimals)}; pulled ${fmt(e.loanPulled, from.loan.decimals)} ${from.loan.symbol}; borrowed ${fmt(e.borrowed, to.loan.decimals)} on ${to.key}`,
);
if (e.loanPulled !== plan.args.pullLoan) throw new Error(`pulled ${e.loanPulled}, planned ${plan.args.pullLoan}`);

// 4. Where it landed.
const [fromAfter, toAfter] = await Promise.all([
  readMarketSnapshot(client, d, from).then((s) => readPosition(client, d, s, account.address)),
  readMarketSnapshot(client, d, to).then(async (s) => ({ s, p: await readPosition(client, d, s, account.address) })),
]);
console.log(`  ${from.key} now: ${fmt(fromAfter.collateral, from.collateral.decimals)} ${from.symbol}, ${fmt(fromAfter.debt, from.loan.decimals)} owed`);
const landed = requirePrice(toAfter.s);
const ltv = toAfter.p.collateral === 0n ? 0 : Number(toAfter.p.debt) / Number((toAfter.p.collateral * landed.oraclePrice) / 10n ** 36n);
console.log(`  ${to.key} now: ${fmt(toAfter.p.collateral, to.collateral.decimals)} ${to.symbol}, ${fmt(toAfter.p.debt, to.loan.decimals)} owed, LTV ${(ltv * 100).toFixed(2)}%`);
if (fromAfter.collateral !== 0n || fromAfter.borrowShares !== 0n) throw new Error(`${from.key} still holds a position`);
if (BigInt(Math.round(ltv * 1e6)) * 10n ** 12n > plan.args.maxLtv) throw new Error("landed above the plan's ceiling");
