/**
 * Shared pieces of the liquidation lab (the isolated LAB market from contracts/script/DeployLiquidationLab.s.sol):
 * the LAB market and deployment, a client, a deployer account (the LAB feed's updater) and the price / liquidate
 * helpers used by liquidation-lab.ts, lab-price.ts and lab-liquidate.ts.
 */
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  maxUint256,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  feedAbi,
  getDeployment,
  marketMakerAbi,
  morphoAbi,
  positionMetrics,
  readMarketSnapshot,
  requirePrice,
  readPosition,
  robinhoodTestnet,
  tokenAbi,
  toMarket,
  type SkateDeployment,
  type SkateMarket,
} from "../src";
import { testnetTransport } from "./testnet-rpc";

const pk = process.env.DEPLOYER_PK as Hex | undefined;
if (!pk) throw new Error("Set DEPLOYER_PK (the LAB feed updater): set -a; . contracts/.env; set +a");
const transport = testnetTransport();
export const client = createPublicClient({ chain: robinhoodTestnet, transport, pollingInterval: 500 }) as PublicClient;
export const walletFor = (account: PrivateKeyAccount) => createWalletClient({ chain: robinhoodTestnet, transport, account });
export const explorer = robinhoodTestnet.blockExplorers.default.url;
export const deployer = privateKeyToAccount(pk);

const labFeedAbi = parseAbi(["function setAnswer(int256 answer, uint256 publishedAt)"]);

const base = getDeployment(robinhoodTestnet.id);
const lab = JSON.parse(
  readFileSync(new URL(`../../../contracts/deployments/${robinhoodTestnet.id}.lab.json`, import.meta.url), "utf8").replace(
    /:\s*(\d{16,})/g,
    ': "$1"',
  ),
);
export const usdg = base.markets[0]!.loan;
export const market: SkateMarket = toMarket(
  { usdg: base.usdg, usdgFeed: usdg.feed, adaptiveCurveIrm: base.irm },
  { ...lab, collateralDecimals: Number(lab.collateralDecimals), poolFee: Number(lab.poolFee), poolTickSpacing: Number(lab.poolTickSpacing) },
);
export const d: SkateDeployment = { ...base, markets: [market] };

export const fmt = (x: bigint, dec: number) => (Number(x) / 10 ** dec).toLocaleString(undefined, { maximumFractionDigits: 4 });
export const usd = (x: number) => `$${x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function send(
  account: PrivateKeyAccount,
  label: string,
  to: Address,
  data: Hex,
  opts: { gas?: bigint; value?: bigint } = {},
) {
  const hash = await walletFor(account).sendTransaction({ to, data, ...opts });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`${r.status === "success" ? "✓" : "✗"} ${label}  ${explorer}/tx/${hash}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
  return r;
}

/** Set the LAB feed (8 decimals), published at the latest block's timestamp. Only the deployer can. */
export async function setPrice(price: number) {
  const block = await client.getBlock();
  const answer = BigInt(Math.round(price * 1e8));
  const data = encodeFunctionData({ abi: labFeedAbi, functionName: "setAnswer", args: [answer, block.timestamp] });
  await send(deployer, `set ${market.symbol} feed to ${usd(price)}`, market.collateral.feed, data);
  // Arbitrage the LAB pool to the new price, as the keeper does for the live markets every minute.
  if (d.marketMaker) {
    await send(deployer, "align pools to the oracle", d.marketMaker, encodeFunctionData({ abi: marketMakerAbi, functionName: "alignAll" }));
  }
}

export async function readFeedPrice() {
  const [, answer] = await client.readContract({ address: market.collateral.feed, abi: feedAbi, functionName: "latestRoundData" });
  return Number(answer) / 1e8;
}

export async function report(label: string, user: Address) {
  const snap = requirePrice(await readMarketSnapshot(client, d, market));
  const pos = await readPosition(client, d, snap, user);
  const m = positionMetrics(market, pos, snap.oraclePrice);
  console.log(
    `  ${label}: ${fmt(pos.collateral, market.collateral.decimals)} ${market.symbol} @ ${usd(snap.priceUsd)}, ` +
      `debt ${fmt(pos.debt, 6)} USDG, LTV ${(m.ltv * 100).toFixed(2)}% (liquidates at ${(Number(market.params.lltv) / 1e16).toFixed(1)}%), ` +
      `health ${Number.isFinite(m.healthFactor) ? m.healthFactor.toFixed(4) : "∞"}` +
      (m.liquidationPrice ? `, liq price ${usd(m.liquidationPrice)}` : ""),
  );
  return { snap, pos, m };
}

export const liquidateArgs = (borrower: Address, shares: bigint) => [market.params, borrower, 0n, shares, "0x"] as const;

/** Give a liquidator USDG from the faucet and let Morpho pull it. */
export async function prepareLiquidator(liquidator: PrivateKeyAccount, { faucet = true, approve = true } = {}) {
  if (faucet) await send(liquidator, "faucet USDG", usdg.address, encodeFunctionData({ abi: tokenAbi, functionName: "faucet" }));
  if (approve)
    await send(
      liquidator,
      "approve USDG → Morpho",
      usdg.address,
      encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [d.morpho, maxUint256] }),
    );
}

/** Repay every borrow share of `borrower` and seize the matching collateral plus the incentive. Prints the event. */
export async function liquidate(liquidator: PrivateKeyAccount, borrower: Address, shares: bigint, priceUsd: number) {
  const receipt = await send(
    liquidator,
    "liquidate (repay all debt)",
    d.morpho,
    encodeFunctionData({ abi: morphoAbi, functionName: "liquidate", args: liquidateArgs(borrower, shares) }),
  );
  const [ev] = parseEventLogs({ abi: morphoAbi, eventName: "Liquidate", logs: receipt.logs });
  if (!ev) throw new Error("No Liquidate event in the receipt");
  const { repaidAssets, seizedAssets, badDebtAssets } = ev.args;
  const repaidUsd = Number(repaidAssets) / 1e6;
  const seizedUsd = (Number(seizedAssets) / 10 ** market.collateral.decimals) * priceUsd;
  console.log(
    `  Liquidate event: repaid ${fmt(repaidAssets, 6)} USDG, seized ${fmt(seizedAssets, market.collateral.decimals)} ${market.symbol} ` +
      `(worth ${usd(seizedUsd)}), bad debt ${fmt(badDebtAssets, 6)} USDG, liquidator profit ${usd(seizedUsd - repaidUsd)} ` +
      `(${((seizedUsd / repaidUsd - 1) * 100).toFixed(2)}% incentive)`,
  );
  return { repaidAssets, seizedAssets, badDebtAssets, repaidUsd, seizedUsd };
}
