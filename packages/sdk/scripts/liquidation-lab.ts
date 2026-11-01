/**
 * Liquidation lab on Robinhood Chain Testnet, against the isolated LAB market (contracts/script/DeployLiquidationLab.s.sol).
 * A fresh borrower opens a leveraged LAB position through Skate's normal one-bundle path, a liquidator shows Morpho
 * refusing to liquidate a healthy position, the deployer drops the LAB feed just below the liquidation price, and the
 * liquidator repays the whole debt and seizes collateral plus Morpho's liquidation incentive. The price is then reset.
 *
 * Borrower and liquidator are fresh wallets funded with a little ETH by the deployer, who is the LAB feed's updater.
 *
 *   set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk liquidation-lab
 *
 * Optional env: LAB_EQUITY (LAB tokens, default 10), LAB_LEVERAGE (default 3), LAB_DROP_BELOW_LIQ_BPS (default 50),
 * LAB_KEEP_PRICE=1 to leave the crashed price in place.
 */
import { encodeFunctionData, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  authorizationTypedData,
  buildOpenBundle,
  encodeMulticall,
  estimateBundleGas,
  morphoAbi,
  planIncrease,
  readMarketSnapshot,
  requirePrice,
  readPosition,
  readWallet,
  robinhoodTestnet,
  marketQuoter,
  tokenAbi,
  type SignedAuthorization,
} from "../src";
import {
  client,
  d,
  deployer,
  fmt,
  liquidate,
  liquidateArgs,
  market,
  prepareLiquidator,
  readFeedPrice,
  report,
  send,
  setPrice,
  usd,
  usdg,
  walletFor,
} from "./lab";

const quoter = marketQuoter(client, d);

const borrower = privateKeyToAccount(generatePrivateKey());
const liquidator = privateKeyToAccount(generatePrivateKey());
const equity = BigInt(process.env.LAB_EQUITY ?? "10") * 10n ** BigInt(market.collateral.decimals);
const leverage = Number(process.env.LAB_LEVERAGE ?? "3");
const dropBps = Number(process.env.LAB_DROP_BELOW_LIQ_BPS ?? "50");

console.log(`Skate liquidation lab on ${robinhoodTestnet.name}, market ${market.symbol} (LLTV ${Number(market.params.lltv) / 1e16}%)`);
console.log(`  borrower ${borrower.address}\n  liquidator ${liquidator.address}`);
const startPrice = await readFeedPrice();

// 1. Gas for the two fresh wallets.
for (const [name, a] of [["borrower", borrower], ["liquidator", liquidator]] as const) {
  await send(deployer, `fund ${name} with 0.00005 ETH`, a.address, "0x", { value: parseEther("0.00005") });
}

// 2. Borrower opens a leveraged position the way the app does: faucet, approve, sign authorization, one bundle.
await send(borrower, `faucet ${market.symbol}`, market.collateral.address, encodeFunctionData({ abi: tokenAbi, functionName: "faucet" }));
await send(
  borrower,
  `approve ${market.symbol} → GeneralAdapter1`,
  market.collateral.address,
  encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [d.generalAdapter1, equity] }),
);
const w = await readWallet(client, d, market, borrower.address);
const message = {
  authorizer: borrower.address,
  authorized: d.generalAdapter1,
  isAuthorized: true,
  nonce: w.morphoNonce,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 1800),
};
const sig = await walletFor(borrower).signTypedData(authorizationTypedData({ chainId: d.chainId, morpho: d.morpho, ...message }));
const authorization: SignedAuthorization = {
  authorization: message,
  signature: { r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130, 132), 16) },
};
let snap = requirePrice(await readMarketSnapshot(client, d, market));
let pos = await readPosition(client, d, snap, borrower.address);
const open = await planIncrease({ snap, position: pos, addCollateral: equity, targetLeverage: leverage, quoter });
const openBundle = buildOpenBundle({ deployment: d, market, user: borrower.address }, { ...open.args, authorization });
await send(
  borrower,
  `open ${leverage}x on ${fmt(equity, market.collateral.decimals)} ${market.symbol} (one bundle)`,
  d.bundler3,
  encodeMulticall(openBundle),
  { gas: await estimateBundleGas(client, borrower.address, d.bundler3, openBundle) },
);
const opened = await report("opened", borrower.address);
const equityBefore = Number(opened.m.equity) / 1e6;

// 3. Liquidator gets USDG and tries a healthy position: Morpho refuses.
await prepareLiquidator(liquidator);
try {
  await client.simulateContract({
    account: liquidator,
    address: d.morpho,
    abi: morphoAbi,
    functionName: "liquidate",
    args: liquidateArgs(borrower.address, opened.pos.borrowShares),
  });
  throw new Error("Expected Morpho to refuse liquidating a healthy position");
} catch (e) {
  const reason = (e as { shortMessage?: string }).shortMessage ?? String(e);
  if (!reason.includes("position is healthy")) throw e;
  console.log(`✓ liquidation refused while healthy: "${reason}"`);
}

// 4. Crash the price to just below the liquidation price.
const crashPrice = opened.m.liquidationPrice! * (1 - dropBps / 10_000);
console.log(
  `  dropping ${market.symbol} ${(100 * (1 - crashPrice / opened.snap.priceUsd)).toFixed(2)}%: ` +
    `${usd(opened.snap.priceUsd)} → ${usd(crashPrice)} (${dropBps / 100}% below the liquidation price)`,
);
await setPrice(crashPrice);
const crashed = await report("after crash", borrower.address);

// 5. Liquidate: repay every borrow share, seize the matching collateral plus the incentive.
const usdgBefore = await client.readContract({ address: usdg.address, abi: tokenAbi, functionName: "balanceOf", args: [liquidator.address] });
const { repaidUsd, seizedUsd } = await liquidate(liquidator, borrower.address, crashed.pos.borrowShares, crashed.snap.priceUsd);
const usdgAfter = await client.readContract({ address: usdg.address, abi: tokenAbi, functionName: "balanceOf", args: [liquidator.address] });
const liqBalance = await client.readContract({
  address: market.collateral.address,
  abi: tokenAbi,
  functionName: "balanceOf",
  args: [liquidator.address],
});

console.log(
  `  liquidator: paid ${fmt(usdgBefore - usdgAfter, 6)} USDG, received ${fmt(liqBalance, market.collateral.decimals)} ${market.symbol} ` +
    `worth ${usd(seizedUsd)}, profit ${usd(seizedUsd - repaidUsd)} (${((seizedUsd / repaidUsd - 1) * 100).toFixed(2)}% incentive)`,
);
const after = await report("borrower after", borrower.address);
const equityAfter = Number(after.m.equity) / 1e6;
console.log(
  `  borrower equity: ${usd(equityBefore)} at open → ${usd(Number(crashed.m.equity) / 1e6)} after the crash → ` +
    `${usd(equityAfter)} after liquidation (penalty ${usd(seizedUsd - repaidUsd)})`,
);

// 6. Reset the price so the next run starts from the same place.
if (process.env.LAB_KEEP_PRICE !== "1") await setPrice(startPrice);
console.log("Liquidation lab finished.");
