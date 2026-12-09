/**
 * End-to-end against the real contracts on a local anvil chain.
 * Prereq: `anvil` on :8545, then `forge script script/DeploySkate.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
 * --private-key <anvil key 0>` and `pnpm sync-deployments --local` (re-sync without it before committing). Skipped
 * automatically when anvil isn't reachable.
 * SKATE_ANVIL_RPC points it elsewhere, e.g. a throwaway `anvil --port 8547 --fork-url http://127.0.0.1:8545`.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  encodeFunctionData,
  http,
  maxUint256,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  authorizationTypedData,
  buildDeleverageBundle,
  buildOpenBundle,
  buildRepayBundle,
  deployments,
  encodeMulticall,
  encodeRouterSwap,
  feedAbi,
  getMarket,
  localAnvil,
  marketMakerAbi,
  planClose,
  planDecrease,
  planIncrease,
  planRepayClose,
  positionMetrics,
  collateralValue,
  oracleMinOut,
  PriceDeviationError,
  StalePriceError,
  readMarketSnapshot,
  requirePrice,
  readPosition,
  readWallet,
  uniswapQuoter,
  tokenAbi,
  universalRouterAbi,
  type SignedAuthorization,
} from "../src";

// Anvil's well-known dev accounts (never use outside a local chain): #0 deploys and owns the mocks, #1 is the user,
// #2 plays a MEV searcher.
const deployerAccount = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const searcher = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const transport = http(process.env.SKATE_ANVIL_RPC ?? "http://127.0.0.1:8545");
const publicClient = createPublicClient({ chain: localAnvil, transport, pollingInterval: 200 }) as PublicClient;
const wallet = createWalletClient({ chain: localAnvil, transport, account });
const d = deployments[31337];

const reachable = await publicClient.getChainId().then(
  (id) => id === 31337 && !!d,
  () => false,
);

const owner = createWalletClient({ chain: localAnvil, transport, account: deployerAccount });
const attacker = createWalletClient({ chain: localAnvil, transport, account: searcher });
const mintAbi = parseAbi(["function mint(address to, uint256 amount)", "function transfer(address to, uint256 amount) returns (bool)"]);

async function mined(hash: Hex) {
  const r = await publicClient.waitForTransactionReceipt({ hash });
  expect(r.status).toBe("success");
}

/** A searcher's plain pool trade: mint `amountIn` of `tokenIn`, pay the router, sell it. */
async function searcherSwap(pool: Parameters<typeof encodeRouterSwap>[0], tokenIn: Address, amountIn: bigint) {
  await mined(await owner.writeContract({ address: tokenIn, abi: mintAbi, functionName: "mint", args: [searcher.address, amountIn] }));
  await mined(
    await attacker.writeContract({ address: tokenIn, abi: mintAbi, functionName: "transfer", args: [d!.uniswap.universalRouter, amountIn] }),
  );
  const { timestamp } = await publicClient.getBlock();
  const data = encodeRouterSwap(pool, tokenIn, searcher.address, { minAmountOut: 0n, minPriceX36: 0n, deadline: timestamp + 600n }, amountIn);
  await mined(await attacker.sendTransaction({ to: d!.uniswap.universalRouter, data }));
}

/** The market maker (the testnet's arbitrageur) pulls every pool back to the oracle. */
async function alignPools() {
  await mined(await owner.writeContract({ address: d!.marketMaker!, abi: marketMakerAbi, functionName: "alignAll" }));
}

/** The custom error a call reverts with, decoded against the router's errors. */
async function revertReason(to: Hex, data: Hex): Promise<string> {
  try {
    await publicClient.call({ account: account.address, to, data });
  } catch (e) {
    const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError || "data" in (x as object)) : null;
    const raw = (revert as { data?: Hex | { data?: Hex } } | null)?.data;
    const hex = typeof raw === "string" ? raw : raw?.data;
    if (hex) return decodeErrorResult({ abi: universalRouterAbi, data: hex }).errorName;
    throw e;
  }
  throw new Error("expected a revert");
}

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
  const quoter = d ? uniswapQuoter(publicClient, d) : undefined!;
  const tokenCall = (fn: "faucet" | "approve", args: unknown[] = []) =>
    ({ abi: tokenAbi, functionName: fn, args }) as never;

  beforeAll(async () => {
    const { encodeFunctionData, parseAbi } = await import("viem");
    // Anvil has no keeper, so feeds keep their deploy time and age from there. Re-stamp every feed at the current block
    // time with anvil's deployer (the feeds' updater) to keep tests deterministic.
    const deployer = createWalletClient({
      chain: localAnvil,
      transport,
      account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"),
    });
    const setAnswer = parseAbi(["function setAnswer(int256 answer, uint256 publishedAt)"]);
    const { timestamp } = await publicClient.getBlock();
    for (const m of d!.markets) {
      for (const feed of [m.collateral.feed, m.loan.feed]) {
        if (feed === zeroAddress) continue; // a vault market (spUSDG) has no feed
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
    const snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
    const before = await readPosition(publicClient, d!, snap, account.address);
    const plan = await planIncrease({ snap, position: before, addCollateral: 10n * 10n ** 18n, targetLeverage: 3, quoter });

    const w = await readWallet(publicClient, d!, nvda, account.address);
    const authorization = w.adapterAuthorized ? undefined : await signAuth();
    const bundle = buildOpenBundle({ deployment: d!, market: nvda, user: account.address }, { ...plan.args, authorization });
    await send(d!.bundler3, encodeMulticall(bundle));

    const snap2 = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
    const after = await readPosition(publicClient, d!, snap2, account.address);
    const m = positionMetrics(nvda, after, snap2.oraclePrice);
    expect(m.leverage).toBeGreaterThan(2.97);
    expect(m.leverage).toBeLessThan(3.03);
    expect(after.collateral).toBeGreaterThanOrEqual(plan.preview.collateral - 10n ** 15n);
    expect(after.debt).toBeGreaterThan(0n);
  });

  it("deleverages 3x -> 2x, then closes back to NVDA", async () => {
    let snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
    let pos = await readPosition(publicClient, d!, snap, account.address);
    const down = await planDecrease({ snap, position: pos, targetLeverage: 2, quoter });
    expect(down.closes).toBe(false);
    await send(d!.bundler3, encodeMulticall(buildDeleverageBundle({ deployment: d!, market: nvda, user: account.address }, down.args)));

    snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
    pos = await readPosition(publicClient, d!, snap, account.address);
    const lev = positionMetrics(nvda, pos, snap.oraclePrice).leverage;
    expect(lev).toBeGreaterThan(1.97);
    expect(lev).toBeLessThan(2.03);

    const close = await planClose({ snap, position: pos, receive: "collateral", quoter });
    await send(d!.bundler3, encodeMulticall(buildDeleverageBundle({ deployment: d!, market: nvda, user: account.address }, close.args)));
    snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
    pos = await readPosition(publicClient, d!, snap, account.address);
    expect(pos.borrowShares).toBe(0n);
    expect(pos.collateral).toBe(0n);
  });

  it("opens cbBTC at 4x from USDG equity and closes to USDG", async () => {
    let snap = requirePrice(await readMarketSnapshot(publicClient, d!, cbbtc));
    let pos = await readPosition(publicClient, d!, snap, account.address);
    const plan = await planIncrease({ snap, position: pos, addLoan: 2_000n * 10n ** 6n, targetLeverage: 4, quoter });
    await send(d!.bundler3, encodeMulticall(buildOpenBundle({ deployment: d!, market: cbbtc, user: account.address }, plan.args)));

    snap = requirePrice(await readMarketSnapshot(publicClient, d!, cbbtc));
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
    // Got back ~$2,000 minus two rounds of 0.05% pool fees and a little price impact on ~$6k-8k.
    expect(Number(usdgAfter - usdgBefore) / 1e6).toBeGreaterThan(1_970);
  });

  describe("MEV protection", () => {
    const equity = 10n * 10n ** 18n;

    it("refuses to plan against a pool pushed away from the oracle (poisoned quote)", async () => {
      // A searcher buys ~$400k of NVDA, lifting the pool ~8% above the oracle before the user quotes.
      await searcherSwap(nvda.pool, d!.usdg, 400_000n * 10n ** 6n);
      const snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
      expect(snap.poolDeviationBps).toBeGreaterThan(150);
      const position = await readPosition(publicClient, d!, snap, account.address);
      await expect(planIncrease({ snap, position, addCollateral: equity, targetLeverage: 3, quoter })).rejects.toBeInstanceOf(
        PriceDeviationError,
      );

      // Once arbitrage restores the price, the same plan goes through.
      await alignPools();
      const fresh = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
      expect(fresh.poolDeviationBps).toBeLessThanOrEqual(1);
      const plan = await planIncrease({ snap: fresh, position, addCollateral: equity, targetLeverage: 3, quoter });
      expect(plan.preview.oracleDeviationBps).toBeLessThan(50);
    });

    it("reverts a signed open when a searcher front-runs it past the slippage limit", async () => {
      await send(nvda.collateral.address, encodeFunctionData(tokenCall("faucet")));
      const snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
      const position = await readPosition(publicClient, d!, snap, account.address);
      const plan = await planIncrease({ snap, position, addCollateral: equity, targetLeverage: 3, quoter, slippageBps: 30 });
      const data = encodeMulticall(buildOpenBundle({ deployment: d!, market: nvda, user: account.address }, plan.args));

      await searcherSwap(nvda.pool, d!.usdg, 100_000n * 10n ** 6n); // ~2% up, past the 0.3% limit
      expect(await revertReason(d!.bundler3, data)).toBe("V4TooLittleReceived");
      await alignPools();
    });

    it("lands a sandwiched open inside the slippage limit and never below the oracle limit", async () => {
      await send(nvda.collateral.address, encodeFunctionData(tokenCall("faucet")));
      await alignPools();
      const snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
      const position = await readPosition(publicClient, d!, snap, account.address);
      const plan = await planIncrease({ snap, position, addCollateral: equity, targetLeverage: 3, quoter });
      const amountIn = plan.args.borrowAssets + plan.args.equityLoan;
      expect(plan.preview.maxLossBps).toBe(180);
      expect(plan.args.minCollateralOut).toBeGreaterThanOrEqual(oracleMinOut(amountIn, snap.oraclePrice, "buyCollateral", 180));
      const data = encodeMulticall(buildOpenBundle({ deployment: d!, market: nvda, user: account.address }, plan.args));

      await searcherSwap(nvda.pool, d!.usdg, 5_000n * 10n ** 6n); // ~0.1% up: inside the 0.3% slippage
      await send(d!.bundler3, data);
      const after = await readPosition(publicClient, d!, snap, account.address);
      const got = after.collateral - position.collateral - equity;
      expect(got).toBeGreaterThanOrEqual(plan.args.minCollateralOut);
      // Loss vs the oracle stays inside the plan's own worst case.
      expect(amountIn - collateralValue(got, snap.oraclePrice)).toBeLessThanOrEqual(plan.preview.worstCaseSwapCost);
      await alignPools();
    });

    it("refuses to add leverage on a stale price but still closes", async () => {
      const setAnswer = parseAbi(["function setAnswer(int256 answer, uint256 publishedAt)"]);
      // A feed takes no round older than its last, so the price goes stale as it does on chain: a week with no update,
      // past every age the factory's guard allows a stock market in or out of session (100 h; USDG's feed 26 h).
      await publicClient.request({ method: "evm_increaseTime" as never, params: [7 * 24 * 3600] as never });
      await publicClient.request({ method: "evm_mine" as never, params: [] as never });
      const snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
      expect(snap.priceStale).toBe(true);
      const position = await readPosition(publicClient, d!, snap, account.address);
      await expect(planIncrease({ snap, position, addCollateral: equity, targetLeverage: 3, quoter })).rejects.toBeInstanceOf(StalePriceError);
      const close = await planClose({ snap, position, receive: "collateral", quoter });
      await send(d!.bundler3, encodeMulticall(buildDeleverageBundle({ deployment: d!, market: nvda, user: account.address }, close.args)));
      // Fresh again for the tests after this one.
      const { timestamp } = await publicClient.getBlock();
      for (const feed of [nvda.collateral.feed, nvda.loan.feed]) {
        const [, answer] = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" });
        await mined(await owner.writeContract({ address: feed, abi: setAnswer, functionName: "setAnswer", args: [answer, timestamp] }));
      }
    });

    it("reverts once the deadline has passed, so a held-back transaction can't be mined later", async () => {
      const snap = requirePrice(await readMarketSnapshot(publicClient, d!, nvda));
      const position = await readPosition(publicClient, d!, snap, account.address);
      const plan = await planIncrease({ snap, position, addCollateral: equity, targetLeverage: 3, quoter, deadlineSeconds: 60 });
      const data = encodeMulticall(buildOpenBundle({ deployment: d!, market: nvda, user: account.address }, plan.args));

      await publicClient.request({ method: "evm_increaseTime" as never, params: [120] as never });
      await publicClient.request({ method: "evm_mine" as never, params: [] as never });
      expect(await revertReason(d!.bundler3, data)).toBe("TransactionDeadlinePassed");
    });
  });
});

describe.skipIf(!reachable)("Repay from the wallet", () => {
  const syrup = d ? getMarket(d, "syrupUSDG") : undefined!;
  const quoter = d ? uniswapQuoter(publicClient, d) : undefined!;
  const erc20 = parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function faucet()",
    "function approve(address, uint256) returns (bool)",
  ]);
  const balance = (token: Address) => publicClient.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] });
  const position = async () => readPosition(publicClient, d!, requirePrice(await readMarketSnapshot(publicClient, d!, syrup)), account.address);
  const ctx = () => ({ deployment: d!, market: syrup, user: account.address });

  beforeAll(async () => {
    // Anvil has no keeper: stamp the rate feeds now. Then USDG for the deposits and the repays, and the allowances.
    const setAnswer = parseAbi(["function setAnswer(int256 answer, uint256 publishedAt)"]);
    const { timestamp } = await publicClient.getBlock();
    for (const feed of [syrup.collateral.feed, syrup.loan.feed]) {
      const [, answer] = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" });
      await mined(await owner.writeContract({ address: feed, abi: setAnswer, functionName: "setAnswer", args: [answer, timestamp] }));
    }
    for (let i = 0; i < 2; i++) await send(d!.usdg, encodeFunctionData({ abi: erc20, functionName: "faucet" }));
    for (const token of [d!.usdg, syrup.collateral.address])
      await send(token, encodeFunctionData({ abi: erc20, functionName: "approve", args: [d!.generalAdapter1, maxUint256] }));
  });

  /** A 5x syrupUSDG loop from 1,000 USDG, signing the adapter's authorization the first time. */
  async function openLoop() {
    const snap = requirePrice(await readMarketSnapshot(publicClient, d!, syrup));
    const pos = await readPosition(publicClient, d!, snap, account.address);
    const plan = await planIncrease({ snap, position: pos, addLoan: 1_000n * 10n ** 6n, targetLeverage: 5, quoter });
    const w = await readWallet(publicClient, d!, syrup, account.address);
    const authorization = w.adapterAuthorized ? undefined : await signAuth();
    await send(d!.bundler3, encodeMulticall(buildOpenBundle(ctx(), { ...plan.args, authorization })));
    const opened = await position();
    expect(opened.borrowShares).toBeGreaterThan(0n);
    return opened;
  }

  /** Close with USDG from the wallet; the position must end empty with every unit of collateral back. */
  async function repayClose() {
    const snap = requirePrice(await readMarketSnapshot(publicClient, d!, syrup));
    const pos = await readPosition(publicClient, d!, snap, account.address);
    const plan = planRepayClose({ snap, position: pos });
    const [collateralBefore, usdgBefore] = await Promise.all([balance(syrup.collateral.address), balance(d!.usdg)]);
    await send(d!.bundler3, encodeMulticall(buildRepayBundle(ctx(), plan.args)));

    const after = await position();
    expect(after.collateral).toBe(0n);
    expect(after.borrowShares).toBe(0n);
    expect((await balance(syrup.collateral.address)) - collateralBefore).toBe(pos.collateral);
    // Paid the debt (plus any interest since the snapshot), never more than was pulled.
    const paid = usdgBefore - (await balance(d!.usdg));
    expect(paid).toBeGreaterThanOrEqual(pos.debt);
    expect(paid).toBeLessThanOrEqual(plan.args.pull);
  }

  it("closes a 5x syrupUSDG loop with USDG from the wallet and returns every unit of collateral", async () => {
    await openLoop();
    await repayClose();
  });

  it("still closes while the pool trades far below syrupUSDG's rate, where a swap close is refused", async () => {
    await openLoop();
    // A seller dumps 10M syrupUSDG into the pool, ~5% under Maple's rate. The oracle (the rate) doesn't move.
    await searcherSwap(syrup.pool, syrup.collateral.address, 10_000_000n * 10n ** 6n);
    const snap = requirePrice(await readMarketSnapshot(publicClient, d!, syrup));
    expect(snap.poolDeviationBps).toBeGreaterThan(150);
    const pos = await readPosition(publicClient, d!, snap, account.address);
    await expect(planClose({ snap, position: pos, receive: "loan", quoter })).rejects.toBeInstanceOf(PriceDeviationError);
    await expect(planClose({ snap, position: pos, receive: "collateral", quoter })).rejects.toBeInstanceOf(PriceDeviationError);

    await repayClose();
    await alignPools();
  });
});
