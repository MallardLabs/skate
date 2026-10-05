/**
 * Liquidate a LAB borrower's whole debt (after `lab:price` pushed them past the 77% LLTV).
 * The liquidator is the deployer unless LAB_LIQUIDATOR_PK is set; it faucets USDG and approves Morpho only when needed.
 *
 *   set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk lab:liquidate <borrower>
 */
import { isAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { tokenAbi } from "../src";
import { client, d, deployer, liquidate, market, prepareLiquidator, report, usdg } from "./lab";

const borrower = process.argv[2];
if (!borrower || !isAddress(borrower)) throw new Error("Usage: lab:liquidate <borrower>");
const liquidator = process.env.LAB_LIQUIDATOR_PK ? privateKeyToAccount(process.env.LAB_LIQUIDATOR_PK as Hex) : deployer;
console.log(`Liquidating ${borrower} on ${market.symbol} as ${liquidator.address}`);

const before = await report("borrower", borrower);
if (before.pos.borrowShares === 0n) throw new Error(`${borrower} has no ${market.symbol} debt`);
if (before.m.healthFactor >= 1) throw new Error("Position is healthy; drop the price first: lab:price liq <borrower>");

const [balance, allowance] = await Promise.all([
  client.readContract({ address: usdg.address, abi: tokenAbi, functionName: "balanceOf", args: [liquidator.address] }),
  client.readContract({ address: usdg.address, abi: tokenAbi, functionName: "allowance", args: [liquidator.address, d.morpho] }),
]);
// Morpho rounds the repaid assets up; a 1% buffer covers it and any interest accrued since the read.
const needed = (before.pos.debt * 101n) / 100n;
await prepareLiquidator(liquidator, { faucet: balance < needed, approve: allowance < needed });

await liquidate(liquidator, borrower, before.pos.borrowShares, before.snap.priceUsd);
await report("borrower after", borrower);
