/**
 * Every UniversalRouter buy the SDK builds settles exactly what its payer sent the router, then sweeps any input left
 * there back to the payer (2026-10-29 S-01). The old SETTLE(CONTRACT_BALANCE) sold anything parked in the router too: a
 * sweepable donation of over ~3% of a buy pushed an account's open, first chunk or keeper fill past the premium ceiling
 * (PriceBehind). A sale settles exactly what it sells too, and sweeps the rest of its collateral back (2026-10-29 final
 * F-02): V4Router holds each hop to its per-unit floor on everything settled, so parked collateral sold along with it
 * could drag the sale under its floor and revert it. Only a whole account close settles the balance, since the account
 * decides its amount when it lands (saleSettle.test.ts).
 */
import { decodeAbiParameters, decodeFunctionData, getAddress, maxUint256, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbi, generalAdapter1Abi, universalRouterAbi } from "../src/abis";
import { accountOpenTx, accountReduceTx, marketLeg, uniswapLeg, type AccountHolder } from "../src/account";
import { buildDeleverageBundle, buildOpenBundle } from "../src/bundles";
import { accountOpenChunkedTx, fillChunkTx, nextChunkSwapIn, planChunks } from "../src/chunks";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { ORACLE_PRICE_SCALE, toSharesDown } from "../src/math";
import { planClose, planDecrease, planIncrease } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import { encodeRouterSwap, oracleFloorX36, type Quoter } from "../src/swap";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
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
const deployment: SkateDeployment = {
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ADAPTER,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: ZERO, implementation: ZERO, version: 10 },
  previousAccounts: null,
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
};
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
  guard: { minChunk: 10n * 10n ** 6n },
  trims: null,
} as unknown as MarketSnapshot;
// A pool at the oracle less its 5 bps fee, with a little impact so chunks have something to save.
const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) => {
    const impact = 10_000n - 5n - amountIn / (tokenIn === USDG ? 10n ** 9n : 10n ** 19n);
    return tokenIn === USDG ? (amountIn * ORACLE_PRICE_SCALE * impact) / P / 10_000n : (amountIn * P * impact) / ORACLE_PRICE_SCALE / 10_000n;
  },
  quoteIn: async (_p, tokenIn, amountOut) =>
    tokenIn === USDG ? (amountOut * P * 10_010n) / ORACLE_PRICE_SCALE / 10_000n + 1n : (amountOut * ORACLE_PRICE_SCALE * 10_010n) / P / 10_000n + 1n,
};
const debt = 4_000n * 10n ** 6n;
const position = { collateral: 30n * 10n ** 18n, debt, borrowShares: toSharesDown(debt, state.totalBorrowAssets, state.totalBorrowShares) };
const EMPTY = { collateral: 0n, debt: 0n, borrowShares: 0n };

/**
 * The SETTLE step of UniversalRouter.execute calldata, its currency and amount, and the SWEEP after the swap (token and
 * recipient), if there is one.
 */
function settleOf(routerData: Hex): { currency: string; amount: bigint; sweep: { token: string; to: string } | null } {
  const [commands, inputs] = decodeFunctionData({ abi: universalRouterAbi, data: routerData }).args as [Hex, Hex[], bigint];
  expect(["0x10", "0x1004"]).toContain(commands);
  expect(inputs).toHaveLength(commands === "0x1004" ? 2 : 1);
  let sweep: { token: string; to: string } | null = null;
  if (commands === "0x1004") {
    const [token, to, amountMin] = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], inputs[1]!);
    expect(amountMin).toBe(0n);
    sweep = { token: getAddress(token), to: getAddress(to) };
  }
  const [actions, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], inputs[0]!);
  expect(actions).toBe("0x0b060e");
  const [currency, amount, payerIsUser] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bool" }], params[0]!);
  expect(payerIsUser).toBe(false);
  // The TAKE still sends everything the swap bought (OPEN_DELTA) to the payer's side.
  const [, recipient, takeAmount] = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], params[2]!);
  expect(takeAmount).toBe(0n);
  expect([ACCOUNT, ADAPTER]).toContain(getAddress(recipient));
  return { currency: getAddress(currency), amount, sweep };
}

/** A buy: settles exactly `amount` of USDG and sweeps any USDG left in the router to `to`. */
const buy = (amount: bigint | undefined, to: string = ACCOUNT) => ({ currency: USDG, amount, sweep: { token: USDG, to } });
/** A whole account close: settles whatever NVDA the router holds, with nothing left to sweep. */
const SALE = { currency: NVDA, amount: CONTRACT_BALANCE, sweep: null };
/** A sale of a known amount: settles exactly `amount` of NVDA and sweeps any NVDA left in the router to `to`. */
const sale = (amount: bigint, to: string = ACCOUNT) => ({ currency: NVDA, amount, sweep: { token: NVDA, to } });

/** The route data an account call carries. */
function legOf(data: Hex): Hex {
  const { functionName, args } = decodeFunctionData({ abi: accountAbi, data });
  if (functionName === "fillChunk") return (args[2] as { data: Hex }).data;
  return (args[0] as { swap: { data: Hex } }).swap.data;
}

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

/** The router call inside a wallet bundle's Morpho callback. */
function bundleRouterData(bundle: { to: string; data: Hex }[]): Hex {
  for (const c of bundle) {
    const { args } = decodeFunctionData({ abi: generalAdapter1Abi, data: c.data });
    const inner = args?.find((a) => typeof a === "string" && a.length > 2 + 64 * 4) as Hex | undefined;
    if (!inner) continue;
    try {
      const [calls] = decodeAbiParameters(CALLS, inner);
      const swap = calls.find((x) => getAddress(x.to) === ROUTER);
      if (swap) return swap.data;
    } catch {
      // Not a callback's calls.
    }
  }
  throw new Error("no router call");
}

describe("UniversalRouter buys settle exactly what was sent and sweep the rest back (2026-10-29 S-01)", () => {
  it("encodes the amount and the sweep, or the balance alone", () => {
    const b = { minAmountOut: 1n, minPriceX36: 1n, deadline: 1n };
    expect(settleOf(encodeRouterSwap(market.pool, USDG, ACCOUNT, b, 3_619_302_950n))).toEqual(buy(3_619_302_950n));
    expect(settleOf(encodeRouterSwap(market.pool, USDG, ADAPTER, b, 5n, WALLET)).sweep).toEqual({ token: USDG, to: WALLET });
    expect(settleOf(encodeRouterSwap(market.pool, NVDA, ACCOUNT, b, maxUint256))).toEqual(SALE);
    expect(() => encodeRouterSwap(market.pool, USDG, ACCOUNT, b, 0n)).toThrow(/no amount/);
    // A buy never settles the balance: someone else's tokens would count as what it bought for its input.
    expect(() => uniswapLeg(deployment, market, USDG, ACCOUNT, b, maxUint256)).toThrow(/exact amount/);
  });

  it("an account open settles the plan's routeIn", async () => {
    const plan = await planIncrease({ snap, position: EMPTY, addLoan: 3_000n * 10n ** 6n, targetLeverage: 3, quoter, tradeFeeBps: 10 });
    expect(settleOf(legOf(accountOpenTx(ctx, plan.args, plan.preview.maxLossBps).data))).toEqual(buy(plan.args.routeIn));
    // What the account sends the route: the loan token put in, less skate9's fee (SkateAccount._buy).
    expect(plan.args.routeIn).toBeLessThan(plan.args.borrowAssets + plan.args.equityLoan);
  });

  it("a chunked open's first chunk and a keeper fill settle what each chunk swaps", async () => {
    const plan = (await planChunks({ snap, position: EMPTY, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter, tradeFeeBps: 10 }))!;
    expect(settleOf(legOf(accountOpenChunkedTx(ctx, plan).data))).toEqual(buy(plan.first.routeIn));

    // The worker's fill (apps/worker/src/chunks/run.ts): marketLeg on nextChunkSwapIn, through the SDK.
    const order = { loanLeft: plan.rest.depositLoan, borrowLeft: plan.rest.borrowAssets, chunksLeft: plan.rest.chunks, feeBps: 10, version: 10 };
    const swapIn = nextChunkSwapIn(order, 10);
    const leg = marketLeg(deployment, market, USDG, ACCOUNT, { minAmountOut: 1n, minPriceX36: oracleFloorX36(P, "buyCollateral", 50), deadline: NOW + 300n }, swapIn);
    expect(settleOf(legOf(fillChunkTx(ACCOUNT, market, 1n, leg).data))).toEqual(buy(swapIn));
  });

  it("a partial account sale settles what it sells; a whole close settles the router's balance", async () => {
    // A partial sale that lands after the oracle stops pricing it sends less (the account takes its fee in collateral
    // first): the exact settle then reverts, and the exit is repaying from the wallet.
    const reduce = await planDecrease({ snap, position, targetLeverage: 1.2, quoter });
    expect(reduce.args.collateralToSell).not.toBe(maxUint256);
    expect(settleOf(legOf(accountReduceTx(ctx, reduce.args, reduce.preview.maxLossBps).data))).toEqual(sale(reduce.args.collateralToSell));
    const close = await planClose({ snap, position, receive: "loan", quoter });
    expect(close.args.collateralToSell).toBe(maxUint256);
    expect(settleOf(legOf(accountReduceTx(ctx, close.args, close.preview.maxLossBps).data))).toEqual(SALE);
  });

  it("wallet bundles settle exactly what they send and sweep the rest to the wallet", () => {
    const bounds = { minPriceX36: 1n, deadline: NOW + 600n };
    const open = buildOpenBundle(
      { deployment, market, user: WALLET },
      { equityCollateral: 0n, equityLoan: 1_000n * 10n ** 6n, borrowAssets: 2_000n * 10n ** 6n, minCollateralOut: 1n, ...bounds },
    );
    // Not to the adapter: anyone's next bundle could take what it holds.
    expect(settleOf(bundleRouterData(open))).toEqual(buy(3_000n * 10n ** 6n, WALLET));
    const selling = { repayShares: 1n, minLoanOut: 1n, withdrawRest: false, ...bounds };
    const part = buildDeleverageBundle({ deployment, market, user: WALLET }, { ...selling, collateralToSell: 5n * 10n ** 18n });
    expect(settleOf(bundleRouterData(part))).toEqual(sale(5n * 10n ** 18n, WALLET));
    const whole = buildDeleverageBundle({ deployment, market, user: WALLET }, { ...selling, collateralToSell: maxUint256, routeIn: 30n * 10n ** 18n });
    expect(settleOf(bundleRouterData(whole))).toEqual(sale(30n * 10n ** 18n, WALLET));
  });
});
