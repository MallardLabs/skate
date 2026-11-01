/**
 * Sales and what the router settles (2026-10-29 final F-02). V4Router holds every hop to `minHopPriceX36` on the whole
 * input it settles, so collateral someone parks in UniversalRouter, sold along with a sale that settles the router's
 * balance, can drag the sale's average price under its floor and revert it. A sale whose amount is fixed when it lands
 * (a partial account sale, any wallet bundle) settles exactly that and sweeps the rest of the input back to its payer,
 * like a buy. A whole account close keeps settling the balance (a trim landing first shrinks what the account sends:
 * DOS-4 / A:F-08), and the app sweeps the router's collateral to the wallet before it (sweepRouterTx). Earn legs on a
 * v11 account pull exactly what the account sold from SkateVaultRouter (`vaultRouterPull`).
 */
import { decodeAbiParameters, decodeFunctionData, getAddress, maxUint256, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import * as sdk from "../src/index";
import { accountAbi, generalAdapter1Abi, universalRouterAbi, vaultRouterAbi } from "../src/abis";
import { accountReduceTx, marketLeg, vaultLeg, type AccountHolder } from "../src/account";
import { buildDeleverageBundle } from "../src/bundles";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { ORACLE_PRICE_SCALE, toSharesDown } from "../src/math";
import { planClose, planDecrease } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";
import { stubClient } from "./stubClient";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const SPUSDG = getAddress("0x0648D9f42D8DCA4EB3B1f9404Dda30B3Cd0Dfd71");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const VAULT_ROUTER = getAddress("0xc02E9b47d17dA2adECb1cF70d79dD0a96fb4b0B0");
const ADAPTER = getAddress("0xada0000000000000000000000000000000000ada");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const WALLET = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const NOW = 1_790_000_000n;
const CONTRACT_BALANCE = 1n << 255n;

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770_000_000_000_000_000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const spUSDG: SkateMarket = {
  ...market,
  symbol: "spUSDG",
  id: `0x${"22".repeat(32)}`,
  params: { ...market.params, collateralToken: SPUSDG, lltv: 915_000_000_000_000_000n },
  collateral: { address: SPUSDG, symbol: "spUSDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(SPUSDG, USDG, 0, 0, ZERO),
  vault: true,
};
const deploymentAt = (version: number, pull = false): SkateDeployment => ({
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ADAPTER,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: ZERO, implementation: ZERO, version },
  previousAccounts: { factory: ZERO, implementation: ZERO, version: 10 },
  olderAccounts: [],
  vaultRouter: VAULT_ROUTER,
  ...(pull && { vaultRouterPull: true }),
  markets: [market, spUSDG],
});
const deployment = deploymentAt(10);
const account: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true, version: 10 };
const ctx = { deployment, market, account };

const P = usdToOraclePrice(market, 180);
const state = { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: NOW, fee: 0n };
const snap = {
  market,
  timestamp: NOW,
  state,
  oraclePrice: P,
  swapFeeBps: 5,
  priceUpdatedAt: Number(NOW),
  priceStale: false,
  openCheck: "ok",
  tradeFeeBps: 10,
  accountVersion: 10,
  guard: null,
  trims: null,
} as unknown as MarketSnapshot;
const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) =>
    tokenIn === USDG ? (amountIn * ORACLE_PRICE_SCALE * 9_995n) / P / 10_000n : (amountIn * P * 9_995n) / ORACLE_PRICE_SCALE / 10_000n,
  quoteIn: async (_p, tokenIn, amountOut) =>
    tokenIn === USDG ? (amountOut * P * 10_005n) / ORACLE_PRICE_SCALE / 10_000n + 1n : (amountOut * ORACLE_PRICE_SCALE * 10_005n) / P / 10_000n + 1n,
};
const debt = 4_000n * 10n ** 6n;
const position = { collateral: 30n * 10n ** 18n, debt, borrowShares: toSharesDown(debt, state.totalBorrowAssets, state.totalBorrowShares) };

/** A UniversalRouter call's SETTLE amount and its SWEEP (token, recipient), if any. */
function settleOf(data: Hex): { currency: string; amount: bigint; sweep: { token: string; to: string } | null } {
  const [commands, inputs] = decodeFunctionData({ abi: universalRouterAbi, data }).args as [Hex, Hex[], bigint];
  let sweep: { token: string; to: string } | null = null;
  if (commands === "0x1004") {
    const [token, to] = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], inputs[1]!);
    sweep = { token: getAddress(token), to: getAddress(to) };
  } else expect(commands).toBe("0x10");
  const [, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], inputs[0]!);
  const [currency, amount] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bool" }], params[0]!);
  return { currency: getAddress(currency), amount, sweep };
}
const legOf = (data: Hex) => (decodeFunctionData({ abi: accountAbi, data }).args[0] as { swap: { target: Hex; spender: Hex; prefund: boolean; data: Hex } }).swap;

const CALLS = [
  {
    type: "tuple[]",
    components: [
      { name: "to", type: "address" },
      { name: "data", type: "bytes" },
      { name: "value", type: "uint256" },
      { name: "skipRevert", type: "bool" },
      { name: "callbackHash", type: "bytes32" },
    ],
  },
] as const;
function bundleRouterData(bundle: { data: Hex }[]): Hex {
  for (const c of bundle) {
    const { functionName, args } = decodeFunctionData({ abi: generalAdapter1Abi, data: c.data });
    if (functionName !== "morphoRepay") continue;
    const [calls] = decodeAbiParameters(CALLS, args[5] as Hex);
    return calls.find((x) => getAddress(x.to) === ROUTER)!.data;
  }
  throw new Error("no router call");
}

describe("sales whose amount is fixed when they land settle exactly that and sweep the rest back", () => {
  it("a partial account sale settles the collateral it sells and sweeps the router's collateral to the account", async () => {
    const plan = await planDecrease({ snap, position, targetLeverage: 1.2, quoter });
    const s = settleOf(legOf(accountReduceTx(ctx, plan.args, plan.preview.maxLossBps).data).data);
    expect(s).toEqual({ currency: NVDA, amount: plan.args.collateralToSell, sweep: { token: NVDA, to: ACCOUNT } });
  });

  it("a whole account close still settles the router's balance, with the per-unit floor", async () => {
    const plan = await planClose({ snap, position, receive: "loan", quoter });
    const s = settleOf(legOf(accountReduceTx(ctx, plan.args, plan.preview.maxLossBps).data).data);
    expect(s).toEqual({ currency: NVDA, amount: CONTRACT_BALANCE, sweep: null });
  });

  it("a wallet sale bundle, partial or whole, settles what it withdraws and sweeps the rest to the wallet", async () => {
    const partial = await planDecrease({ snap, position, targetLeverage: 1.2, quoter });
    const p = settleOf(bundleRouterData(buildDeleverageBundle({ deployment, market, user: WALLET }, partial.args)));
    expect(p).toEqual({ currency: NVDA, amount: partial.args.collateralToSell, sweep: { token: NVDA, to: WALLET } });
    const whole = await planClose({ snap, position, receive: "loan", quoter });
    expect(whole.args.collateralToSell).toBe(maxUint256);
    const w = settleOf(bundleRouterData(buildDeleverageBundle({ deployment, market, user: WALLET }, whole.args)));
    expect(w).toEqual({ currency: NVDA, amount: position.collateral, sweep: { token: NVDA, to: WALLET } });
    // Without the planned amount a whole wallet sale has nothing exact to settle.
    expect(() => buildDeleverageBundle({ deployment, market, user: WALLET }, { ...whole.args, routeIn: undefined })).toThrow(/amount it was planned on/);
  });
});

describe("clearing the router before a whole close", () => {
  it("builds a sweep of the router's collateral to the wallet", () => {
    const tx = sdk.sweepRouterTx(deployment, market, WALLET);
    expect(tx.to).toBe(ROUTER);
    const [commands, inputs] = decodeFunctionData({ abi: universalRouterAbi, data: tx.data }).args as [Hex, Hex[], bigint];
    expect(commands).toBe("0x04");
    const [token, to, min] = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], inputs[0]!);
    expect([getAddress(token), getAddress(to), min]).toEqual([NVDA, WALLET, 0n]);
  });

  it("reads the router's collateral, and none for markets that don't sell through it", async () => {
    const { client, calls } = stubClient({ balanceOf: 7n * 10n ** 18n });
    expect(await sdk.readRouterCollateral(client, deployment, market)).toBe(7n * 10n ** 18n);
    expect(calls.at(-1)).toMatchObject({ functionName: "balanceOf", address: NVDA, args: [ROUTER] });
    expect(await sdk.readRouterCollateral(client, deployment, spUSDG)).toBe(0n);
    const mirror = { ...deployment, mirrorRouter: getAddress("0x1111111111111111111111111111111111111111") };
    expect(await sdk.readRouterCollateral(client, mirror, market)).toBe(0n);
  });
});

describe("Earn legs pull from SkateVaultRouter on v11", () => {
  const bounds = { minAmountOut: 5n, minPriceX36: 1n, deadline: NOW + 600n };
  it("approve the router on a v11 account where the deployment's router pulls", () => {
    const d11 = deploymentAt(11, true);
    for (const [tokenIn, amount, fn] of [
      [SPUSDG, maxUint256, "redeem"],
      [SPUSDG, 10n ** 9n, "redeem"],
      [USDG, 10n ** 9n, "deposit"],
    ] as const) {
      const leg = marketLeg(d11, spUSDG, tokenIn, ACCOUNT, bounds, amount, 11);
      expect(leg).toMatchObject({ target: VAULT_ROUTER, spender: VAULT_ROUTER, prefund: false });
      const call = decodeFunctionData({ abi: vaultRouterAbi, data: leg.data });
      expect(call.functionName).toBe(fn);
      expect(call.args[2]).toBe(amount);
    }
    // The account's own version decides: the deployment's current one by default.
    expect(vaultLeg(d11, spUSDG, SPUSDG, ACCOUNT, maxUint256, 1n)).toMatchObject({ prefund: false, spender: VAULT_ROUTER });
  });

  it("keep prefunding older accounts, and any account where the router doesn't pull", () => {
    const d11 = deploymentAt(11, true);
    expect(marketLeg(d11, spUSDG, SPUSDG, ACCOUNT, bounds, maxUint256, 10)).toMatchObject({ prefund: true, spender: ZERO });
    expect(marketLeg(deploymentAt(11), spUSDG, SPUSDG, ACCOUNT, bounds, maxUint256, 11)).toMatchObject({ prefund: true, spender: ZERO });
    expect(marketLeg(deploymentAt(10, true), spUSDG, SPUSDG, ACCOUNT, bounds, maxUint256)).toMatchObject({ prefund: true, spender: ZERO });
  });

  it("carry the holder's version from the account transactions", async () => {
    const d11 = deploymentAt(11, true);
    const eSnap = { ...snap, market: spUSDG, oraclePrice: 10n ** 36n, swapFeeBps: 0, swapFeePips: 0 } as unknown as MarketSnapshot;
    const vaultQuote: Quoter = { quote: async (_p, _t, a) => a, quoteIn: async (_p, _t, a) => a };
    const ePos = { collateral: 10_000n * 10n ** 6n, debt: 8_000n * 10n ** 6n, borrowShares: toSharesDown(8_000n * 10n ** 6n, state.totalBorrowAssets, state.totalBorrowShares) };
    const close = await planClose({ snap: eSnap, position: ePos, receive: "loan", quoter: vaultQuote, tradeFeeBps: 1 });
    const v11 = legOf(accountReduceTx({ deployment: d11, market: spUSDG, account: { ...account, version: 11 } }, close.args, close.preview.maxLossBps).data);
    expect(v11).toMatchObject({ prefund: false, spender: VAULT_ROUTER });
    const v10 = legOf(accountReduceTx({ deployment: d11, market: spUSDG, account: { ...account, version: 10, previous: true } }, close.args, close.preview.maxLossBps).data);
    expect(v10).toMatchObject({ prefund: true });
  });
});

describe("the deployment says whether its vault router pulls", () => {
  it("carries vaultRouterPull from the deployment file", async () => {
    const { toRawDeployment } = await import("../scripts/deployments-lib.mjs");
    const file = { chainId: 46630, vaultRouter: VAULT_ROUTER, vaultRouterPull: true, markets: {} };
    expect(toRawDeployment("46630.json", file).vaultRouterPull).toBe(true);
    expect("vaultRouterPull" in toRawDeployment("46630.json", { ...file, vaultRouterPull: undefined })).toBe(false);
  });
});
