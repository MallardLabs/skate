/**
 * A close to USDG on a pool market sells the account's whole balance when it lands (A:F-08, B:L-21). Its absolute
 * minimum was sized on the balance at planning, so a keeper trim in between made the close revert. Like the vault
 * path, a whole-position sale now asks the router for 1 and carries the planned bound per unit sold instead.
 */
import { decodeAbiParameters, decodeFunctionData, getAddress, maxUint256, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbiV8, universalRouterAbi } from "../src/abis";
import { accountReduceTx } from "../src/account";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { ORACLE_PRICE_SCALE, toSharesDown } from "../src/math";
import { planClose } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import { oracleFloorX36, type Quoter } from "../src/swap";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const NOW = 1_790_000_000n;

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770_000_000_000_000_000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const deployment: SkateDeployment = {
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ZERO,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: getAddress("0xc0000000000000000000000000000000000000c0") },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: ZERO, implementation: ZERO, version: 8 },
  previousAccounts: null,
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
};
const P = usdToOraclePrice(market, 180);
const state = { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: NOW, fee: 0n };
const snap = { market, timestamp: NOW, state, oraclePrice: P, swapFeeBps: 5, priceUpdatedAt: Number(NOW), priceStale: false, openCheck: "ok", tradeFeeBps: 10 } as unknown as MarketSnapshot;
// The pool fills at the oracle price less its 5 bps fee, whatever the size.
const sell = (amountIn: bigint) => (((amountIn * 9995n) / 10000n) * P) / ORACLE_PRICE_SCALE;
const quoter: Quoter = { quote: async (_p, _t, amountIn) => sell(amountIn), quoteIn: async () => 0n };

// 30 NVDA against 4,000 USDG in the trim band's neighbourhood.
const debt = 4_000n * 10n ** 6n;
const position = { collateral: 30n * 10n ** 18n, debt, borrowShares: toSharesDown(debt, state.totalBorrowAssets, state.totalBorrowShares) };

/** The router's bounds as the account would hand them over: amountOutMinimum and minHopPriceX36. */
function routerBounds(data: Hex) {
  const p = decodeFunctionData({ abi: accountAbiV8, data }).args![0] as { minLoanOut: bigint; swap: { data: Hex } };
  const [, inputs] = decodeFunctionData({ abi: universalRouterAbi, data: p.swap.data }).args as [Hex, Hex[], bigint];
  const [, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], inputs[0]!);
  const [swap] = decodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { name: "poolKey", type: "tuple", components: [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }] },
          { name: "zeroForOne", type: "bool" },
          { name: "amountIn", type: "uint128" },
          { name: "amountOutMinimum", type: "uint128" },
          { name: "minHopPriceX36", type: "uint256" },
          { name: "hookData", type: "bytes" },
        ],
      },
    ],
    params[1]!,
  );
  return { accountMin: p.minLoanOut, routerMin: swap.amountOutMinimum, minHop: swap.minHopPriceX36 };
}

describe("a whole-position close to USDG on a pool", () => {
  it("asks for 1 in total and holds the planned bound per unit sold", async () => {
    const plan = await planClose({ snap, position, receive: "loan", quoter, tradeFeeBps: 10 });
    expect(plan.args.collateralToSell).toBe(maxUint256);
    const tx = accountReduceTx({ deployment, market, account: { kind: "account", address: ACCOUNT, deployed: true } }, plan.args, plan.preview.maxLossBps);
    const b = routerBounds(tx.data);
    expect(b.accountMin).toBe(1n);
    expect(b.routerMin).toBe(1n);
    // The quote floor, per unit of what was planned to sell, and never under the oracle floor.
    const perUnit = (plan.args.minLoanOut * ORACLE_PRICE_SCALE) / position.collateral;
    expect(b.minHop).toBe(perUnit > plan.args.minPriceX36 ? perUnit : plan.args.minPriceX36);
    expect(b.minHop).toBeGreaterThanOrEqual(oracleFloorX36(P, "sellCollateral", plan.preview.maxLossBps));
  });

  it("still lands after a trim takes some collateral first", async () => {
    const plan = await planClose({ snap, position, receive: "loan", quoter, tradeFeeBps: 10 });
    const b = routerBounds(accountReduceTx({ deployment, market, account: { kind: "account", address: ACCOUNT, deployed: true } }, plan.args, plan.preview.maxLossBps).data);
    // A keeper trim takes 7% of the collateral before the close lands; the account then sells what's left.
    const left = (position.collateral * 93n) / 100n;
    const out = sell(left);
    expect(out).toBeGreaterThanOrEqual(b.routerMin);
    expect((out * ORACLE_PRICE_SCALE) / left).toBeGreaterThanOrEqual(b.minHop);
    // The minimum sized on the old balance would have refused it.
    expect(out).toBeLessThan(plan.args.minLoanOut);
  });

  it("still refuses a pool pushed below the planned price", async () => {
    const plan = await planClose({ snap, position, receive: "loan", quoter, tradeFeeBps: 10 });
    const b = routerBounds(accountReduceTx({ deployment, market, account: { kind: "account", address: ACCOUNT, deployed: true } }, plan.args, plan.preview.maxLossBps).data);
    const pushed = (sell(position.collateral) * 9_900n) / 10_000n;
    expect((pushed * ORACLE_PRICE_SCALE) / position.collateral).toBeLessThan(b.minHop);
  });
});
