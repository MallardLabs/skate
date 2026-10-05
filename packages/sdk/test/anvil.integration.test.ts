/**
 * End-to-end against the real contracts on a local anvil chain.
 * Prereq: `anvil` on :8545, then `forge script script/DeploySkate.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
 * --private-key <anvil key 0>` and `pnpm sync-deployments`. Skipped automatically when anvil isn't reachable.
 */
import { createPublicClient, createWalletClient, http, maxUint256, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  authorizationTypedData,
  buildDeleverageBundle,
  buildOpenBundle,
  deployments,
  encodeMulticall,
  feedAbi,
  getMarket,
  localAnvil,
  planClose,
  planDecrease,
  planIncrease,
  positionMetrics,
  readMarketSnapshot,
  readPosition,
  readWallet,
  swapperQuoter,
  tokenAbi,
  type SignedAuthorization,
} from "../src";

// Anvil's well-known dev account #1 (never use outside a local chain).
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const transport = http("http://127.0.0.1:8545");
const publicClient = createPublicClient({ chain: localAnvil, transport, pollingInterval: 200 }) as PublicClient;
const wallet = createWalletClient({ chain: localAnvil, transport, account });
const d = deployments[31337];

const reachable = await publicClient.getChainId().then(
  (id) => id === 31337 && !!d,
  () => false,
);

async function send(to: Hex, data: Hex) {
  // Simulate first so a revert surfaces its reason instead of a bare "reverted" receipt.
  await publicClient.call({ account: account.address, to, data });
  const gas = ((await publicClient.estimateGas({ account: account.address, to, data })) * 13n) / 10n;
  const hash = await wallet.sendTransaction({ to, data, gas });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") console.log("REVERTED", hash, "gasUsed", r.gasUsed);
  expect(r.status).toBe("success");
  return r;
}

async function signAuth(): Promise<SignedAuthorization> {
  const w = await readWallet(publicClient, d!, d!.markets[0]!, account.address);
  const message = {
    authorizer: account.address,
    authorized: d!.generalAdapter1,
    isAuthorized: true,
    nonce: w.morphoNonce,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
  };
  const typed = authorizationTypedData({ chainId: 31337, morpho: d!.morpho, ...message });
  const sig = await wallet.signTypedData(typed);
  const r = `0x${sig.slice(2, 66)}` as Hex;
  const s = `0x${sig.slice(66, 130)}` as Hex;
  const v = parseInt(sig.slice(130, 132), 16);
  return { authorization: message, signature: { v, r, s } };
}

describe.skipIf(!reachable)("Skate on anvil", () => {
  const nvda = d ? getMarket(d, "NVDA") : undefined!;
  const cbbtc = d ? getMarket(d, "cbBTC") : undefined!;
  const quoter = d ? swapperQuoter(publicClient, d) : undefined!;
  const tokenCall = (fn: "faucet" | "approve", args: unknown[] = []) =>
    ({ abi: tokenAbi, functionName: fn, args }) as never;

  beforeAll(async () => {
    const { encodeFunctionData, parseAbi } = await import("viem");
    // Anvil has no keeper, so feeds go stale 30 min after the last update and swaps pick up the off-hours surcharge.
    // Re-stamp every feed at the current block time with anvil's deployer (the feeds' updater) to keep tests deterministic.
    const deployer = createWalletClient({
      chain: localAnvil,
      transport,
      account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"),
    });
    const setAnswer = parseAbi(["function setAnswer(int256 answer, uint256 publishedAt)"]);
    const { timestamp } = await publicClient.getBlock();
    for (const m of d!.markets) {
      for (const feed of [m.collateral.feed, m.loan.feed]) {
        const [, answer] = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" });
        const hash = await deployer.writeContract({ address: feed, abi: setAnswer, functionName: "setAnswer", args: [answer, timestamp] });
        await publicClient.waitForTransactionReceipt({ hash });
      }
    }
    for (const token of [nvda.collateral.address, d!.usdg]) {
      await send(token, encodeFunctionData(tokenCall("faucet")));
      await send(token, encodeFunctionData(tokenCall("approve", [d!.generalAdapter1, maxUint256])));
    }
  });

  it("opens NVDA at 3x in one transaction with an in-bundle authorization signature", async () => {
    const snap = await readMarketSnapshot(publicClient, d!, nvda);
    const before = await readPosition(publicClient, d!, snap, account.address);
    const plan = await planIncrease({ snap, position: before, addCollateral: 10n * 10n ** 18n, targetLeverage: 3, quoter });

    const w = await readWallet(publicClient, d!, nvda, account.address);
    const authorization = w.adapterAuthorized ? undefined : await signAuth();
    const bundle = buildOpenBundle({ deployment: d!, market: nvda, user: account.address }, { ...plan.args, authorization });
    await send(d!.bundler3, encodeMulticall(bundle));

    const snap2 = await readMarketSnapshot(publicClient, d!, nvda);
    const after = await readPosition(publicClient, d!, snap2, account.address);
    const m = positionMetrics(nvda, after, snap2.oraclePrice);
    expect(m.leverage).toBeGreaterThan(2.97);
    expect(m.leverage).toBeLessThan(3.03);
    expect(after.collateral).toBeGreaterThanOrEqual(plan.preview.collateral - 10n ** 15n);
    expect(after.debt).toBeGreaterThan(0n);
  });

  it("deleverages 3x -> 2x, then closes back to NVDA", async () => {
    let snap = await readMarketSnapshot(publicClient, d!, nvda);
    let pos = await readPosition(publicClient, d!, snap, account.address);
    const down = await planDecrease({ snap, position: pos, targetLeverage: 2, quoter });
    expect(down.closes).toBe(false);
    await send(d!.bundler3, encodeMulticall(buildDeleverageBundle({ deployment: d!, market: nvda, user: account.address }, down.args)));

    snap = await readMarketSnapshot(publicClient, d!, nvda);
    pos = await readPosition(publicClient, d!, snap, account.address);
    const lev = positionMetrics(nvda, pos, snap.oraclePrice).leverage;
    expect(lev).toBeGreaterThan(1.97);
    expect(lev).toBeLessThan(2.03);

    const close = await planClose({ snap, position: pos, receive: "collateral", quoter });
    await send(d!.bundler3, encodeMulticall(buildDeleverageBundle({ deployment: d!, market: nvda, user: account.address }, close.args)));
    snap = await readMarketSnapshot(publicClient, d!, nvda);
    pos = await readPosition(publicClient, d!, snap, account.address);
    expect(pos.borrowShares).toBe(0n);
    expect(pos.collateral).toBe(0n);
  });

  it("opens cbBTC at 4x from USDG equity and closes to USDG", async () => {
    let snap = await readMarketSnapshot(publicClient, d!, cbbtc);
    let pos = await readPosition(publicClient, d!, snap, account.address);
    const plan = await planIncrease({ snap, position: pos, addLoan: 2_000n * 10n ** 6n, targetLeverage: 4, quoter });
    await send(d!.bundler3, encodeMulticall(buildOpenBundle({ deployment: d!, market: cbbtc, user: account.address }, plan.args)));

    snap = await readMarketSnapshot(publicClient, d!, cbbtc);
    pos = await readPosition(publicClient, d!, snap, account.address);
    const m = positionMetrics(cbbtc, pos, snap.oraclePrice);
    expect(m.leverage).toBeGreaterThan(3.95);
    expect(m.leverage).toBeLessThan(4.05);
    // Exposure ≈ 4 × $2,000.
    expect(Number(m.collateralValue) / 1e6).toBeGreaterThan(7_900);

    const usdgBefore = (await readWallet(publicClient, d!, cbbtc, account.address)).loanBalance;
    const close = await planClose({ snap, position: pos, receive: "loan", quoter });
    await send(d!.bundler3, encodeMulticall(buildDeleverageBundle({ deployment: d!, market: cbbtc, user: account.address }, close.args)));
    const usdgAfter = (await readWallet(publicClient, d!, cbbtc, account.address)).loanBalance;
    // Got back ~$2,000 minus two rounds of 10 bps swap fees on ~$8k.
    expect(Number(usdgAfter - usdgBefore) / 1e6).toBeGreaterThan(1_975);
  });
});
