/**
 * A market whose oracle or feed reverts (2026-10-29 final F-01). The snapshot read survives it and says the price is
 * unavailable, so one broken market doesn't take every other market's snapshot down with it; the planners that need a
 * price refuse it by name; and the two exits the contracts keep open without a price plan on it: closing by repaying
 * from the wallet (planRepayClose), and selling the whole position with skate9's fee taken in collateral
 * (planUnpricedClose, SkateAccount.reduce with fair == 0), bounded by the quote alone.
 */
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  decodeAbiParameters,
  decodeFunctionData,
  encodeErrorResult,
  getAddress,
  http,
  HttpRequestError,
  maxUint256,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";
import * as sdk from "../src/index";
import { accountAbi, feedAbi, generalAdapter1Abi, oracleAbi, universalRouterAbi } from "../src/abis";
import { getDeployment, getMarket, poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { ORACLE_PRICE_SCALE, toSharesDown } from "../src/math";
import { planClose, planDecrease, planIncrease, planRepayClose, planWithdraw } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import { readMarketSnapshot, readPosition, type MarketSnapshot } from "../src/reads";
import type { Quoter } from "../src/swap";
import { stubClient } from "./stubClient";

const d = getDeployment(46630);
const nvda = getMarket(d, "NVDA");
const mstr = getMarket(d, "MSTR");
const reverts = () => {
  throw new Error("execution reverted");
};
/** A revert the way viem reports one from readContract. */
const viemRevert = () => {
  throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: oracleAbi, functionName: "price", message: "execution reverted" }) as BaseError, {
    abi: oracleAbi,
    functionName: "price",
  });
};
/** A real viem client whose every eth_call gets the JSON-RPC `error`, as a node sends it. */
const rpcClient = (error: { code: number; message: string; data?: Hex }) =>
  createPublicClient({
    transport: http("https://rpc.example", {
      retryCount: 0,
      fetchFn: (async (_url: string, init: { body: string }) => {
        const { id } = JSON.parse(init.body) as { id: number };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, error }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    }),
  });
/** The oracle's price() and the feed's round, each read through such a client. */
const rpcPrice = (error: Parameters<typeof rpcClient>[0]) => (a: { address: Address }) =>
  rpcClient(error).readContract({ address: a.address, abi: oracleAbi, functionName: "price" });
const rpcFeed = (error: Parameters<typeof rpcClient>[0]) => (a: { address: Address }) =>
  rpcClient(error).readContract({ address: a.address, abi: feedAbi, functionName: "latestRoundData" });
/** Only NVDA's oracle reverts; every other market's answers. */
const nvdaOracleReverts = (fail: () => never) => (a: { address: string }) =>
  a.address.toLowerCase() === nvda.params.oracle.toLowerCase() ? fail() : 180n * 10n ** 18n;

describe("a snapshot of a market whose oracle or feed can't price it", () => {
  it("survives a reverting price() and says the price is unavailable", async () => {
    for (const fail of [reverts, viemRevert]) {
      const { client } = stubClient({ price: nvdaOracleReverts(fail) });
      const snap = await readMarketSnapshot(client, d, nvda);
      expect(snap.priceUnavailable).toBe(true);
      expect(snap.oraclePrice).toBeNull();
      expect(snap.priceUsd).toBeNull();
      expect((snap as { priceError?: string }).priceError).toBe("oracleReverted");
      // What doesn't need the price is still there: rates, the debt's totals, the fee.
      expect(snap.tradeFeeBps).toBe(10);
      expect(snap.state.totalBorrowAssets).toBeGreaterThan(0n);
      // Another market's snapshot is untouched.
      const other = await readMarketSnapshot(client, d, mstr);
      expect(other.priceUnavailable).toBeFalsy();
      expect(other.oraclePrice).toBe(180n * 10n ** 18n);
    }
  });

  it("calls a zero price, a reverting feed and an oracle with no code unavailable too", async () => {
    const zero = await readMarketSnapshot(stubClient({ price: 0n }).client, d, nvda);
    expect(zero).toMatchObject({ priceUnavailable: true, oraclePrice: null, priceError: "oracleZero" });
    const feed = await readMarketSnapshot(stubClient({ latestRoundData: reverts }).client, d, nvda);
    expect(feed).toMatchObject({ priceUnavailable: true, oraclePrice: null, priceError: "feedReverted", priceStale: true });
    const noCode = () => {
      throw new ContractFunctionExecutionError(new ContractFunctionZeroDataError({ functionName: "price" }) as BaseError, { abi: oracleAbi, functionName: "price" });
    };
    const empty = await readMarketSnapshot(stubClient({ price: noCode }).client, d, nvda);
    expect(empty).toMatchObject({ priceUnavailable: true, oraclePrice: null, priceError: "oracleReverted" });
  });

  it("still fails the snapshot when the RPC itself fails, not the oracle", async () => {
    const down = () => {
      throw new HttpRequestError({ url: "https://rpc.example", details: "fetch failed" });
    };
    await expect(readMarketSnapshot(stubClient({ price: down }).client, d, nvda)).rejects.toThrow(/HTTP request failed/);
  });

  it("fails the snapshot on a node's internal error, which viem reports as a revert with no data (round 3)", async () => {
    // viem 2.57's getContractError turns a JSON-RPC -32603 into ContractFunctionRevertedError. Through a real client,
    // so the error is built as viem builds it.
    const internal = rpcPrice({ code: -32603, message: "internal error" });
    await expect(readMarketSnapshot(stubClient({ price: internal }).client, d, nvda)).rejects.toThrow(/internal error/);
    await expect(readMarketSnapshot(stubClient({ latestRoundData: rpcFeed({ code: -32603, message: "internal error" }) }).client, d, nvda)).rejects.toThrow(
      /internal error/,
    );
    // A provider that puts free text in the error's data hasn't sent a revert either.
    const text = rpcPrice({ code: -32603, message: "internal error", data: "upstream request timed out" as Hex }); // not hex, on purpose
    await expect(readMarketSnapshot(stubClient({ price: text }).client, d, nvda)).rejects.toThrow(/internal error/);
  });

  it("still calls the oracle's own reverts unpriced, however the node words them", async () => {
    const reason = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["bad"] });
    for (const error of [
      // geth: a revert with no data.
      { code: -32000, message: "execution reverted" },
      // A revert with its data.
      { code: 3, message: "execution reverted: bad", data: reason },
      // A node that reports a revert as an internal error says so, or carries the data.
      { code: -32603, message: "execution reverted" },
      { code: -32603, message: "internal error", data: reason },
    ]) {
      const snap = await readMarketSnapshot(stubClient({ price: rpcPrice(error) }).client, d, nvda);
      expect(snap, JSON.stringify(error)).toMatchObject({ priceUnavailable: true, priceError: "oracleReverted" });
    }
  });

  it("lets every market's snapshot settle when one oracle reverts", async () => {
    const { client } = stubClient({ price: nvdaOracleReverts(reverts) });
    const snaps = await Promise.all(d.markets.map((m) => readMarketSnapshot(client, d, m)));
    // Every market on NVDA's oracle loses its price (each curator's NVDA market shares it); the rest keep theirs.
    const onIt = d.markets.filter((m) => m.params.oracle.toLowerCase() === nvda.params.oracle.toLowerCase()).map(sdk.marketKey);
    expect(onIt).toContain("NVDA");
    expect(snaps.filter((s) => s.priceUnavailable).map((s) => sdk.marketKey(s.market))).toEqual(onIt);
    expect(snaps.filter((s) => sdk.isPriced(s))).toHaveLength(d.markets.length - onIt.length);
    expect(d.markets.length - onIt.length).toBeGreaterThan(0);
  });
});

/* Planning on such a snapshot. */

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const TOKEN = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const ADAPTER = getAddress("0xada0000000000000000000000000000000000ada");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const WALLET = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const NOW = 1_790_000_000n;

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: TOKEN, oracle: ZERO, irm: ZERO, lltv: 770_000_000_000_000_000n },
  collateral: { address: TOKEN, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(TOKEN, USDG, 500, 10, ZERO),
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
const account = { kind: "account" as const, address: ACCOUNT, deployed: true, version: 10 };
const P = usdToOraclePrice(market, 180);
const state = { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 5n * 10n ** 13n, totalBorrowShares: 5n * 10n ** 19n, lastUpdate: NOW, fee: 0n };
const base = {
  market,
  timestamp: NOW,
  state,
  swapFeeBps: 5,
  swapFeePips: 500,
  openCheck: "ok",
  guard: null,
  tradeFeeBps: 10,
  accountVersion: 10,
  trims: null,
  trimsUnknown: false,
};
const priced = { ...base, oraclePrice: P, priceUsd: 180, priceUpdatedAt: Number(NOW), priceStale: false, poolPrice: P, poolDeviationBps: 0 } as unknown as MarketSnapshot;
const unpriced = {
  ...base,
  priceUnavailable: true,
  priceError: "oracleReverted",
  oraclePrice: null,
  priceUsd: null,
  priceUpdatedAt: null,
  priceStale: true,
  poolPrice: P,
  poolDeviationBps: null,
} as unknown as MarketSnapshot;
// The pool fills 5 bps under $180.
const quoter: Quoter = {
  quote: async (_p, tokenIn, amountIn) =>
    tokenIn === USDG ? (amountIn * ORACLE_PRICE_SCALE * 9_995n) / P / 10_000n : (amountIn * P * 9_995n) / ORACLE_PRICE_SCALE / 10_000n,
  quoteIn: async (_p, tokenIn, amountOut) =>
    tokenIn === USDG ? (amountOut * P * 10_005n) / ORACLE_PRICE_SCALE / 10_000n + 1n : (amountOut * ORACLE_PRICE_SCALE * 10_005n) / P / 10_000n + 1n,
};
const debt = 4_000n * 10n ** 6n;
const position = { collateral: 30n * 10n ** 18n, debt, borrowShares: toSharesDown(debt, state.totalBorrowAssets, state.totalBorrowShares) };

/** The swap an account reduce carries: its router data and the account call's own arguments. */
function reduceOf(data: Hex) {
  const { functionName, args } = decodeFunctionData({ abi: accountAbi, data });
  expect(functionName).toBe("reduce");
  return args[0] as unknown as { collateralToSell: bigint; minLoanOut: bigint; maxOracleDeviationBps: number; repayShares: bigint; swap: { data: Hex } };
}
function routerSwap(data: Hex) {
  const [commands, inputs] = decodeFunctionData({ abi: universalRouterAbi, data }).args as [Hex, Hex[], bigint];
  const [, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], inputs[0]!);
  const [, settle] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bool" }], params[0]!);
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
  return { commands, settle, minHopPriceX36: (swap as { minHopPriceX36: bigint }).minHopPriceX36, amountOutMinimum: (swap as { amountOutMinimum: bigint }).amountOutMinimum };
}

describe("planning without a price", () => {
  it("refuses every planner that needs the price, by name", async () => {
    const refusals = [
      planIncrease({ snap: unpriced, position, addLoan: 1_000n * 10n ** 6n, targetLeverage: 2, quoter }),
      planDecrease({ snap: unpriced, position, targetLeverage: 1.5, quoter }),
      planClose({ snap: unpriced, position, receive: "loan", quoter }),
      planClose({ snap: unpriced, position, receive: "collateral", quoter }),
      Promise.resolve().then(() => planWithdraw({ snap: unpriced, position, targetLtv: 500_000_000_000_000_000n })),
      sdk.planChunks({ snap: unpriced, position, addLoan: 30_000n * 10n ** 6n, targetLeverage: 3, quoter }),
    ];
    for (const r of refusals) {
      const err = await r.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(sdk.PriceUnavailableError);
      expect((err as Error).message).toBe("No oracle price for NVDA right now.");
    }
  });

  it("plans the close that repays from the wallet", () => {
    const plan = planRepayClose({ snap: unpriced as never, position, tradeFeeBps: 10 });
    expect(plan.closes).toBe(true);
    expect(plan.args.withdrawCollateral).toBe(maxUint256);
    expect(plan.args.pull).toBeGreaterThan(debt);
    // skate9's fee comes out of the collateral; with no price it has no USDG value to show.
    expect(plan.returned).toBe(position.collateral - (position.collateral * 10n + 9_999n) / 10_000n);
    expect(plan.preview.skateFee).toBeUndefined();
  });

  it("plans a whole-position sale with the fee in collateral, bounded by the quote", async () => {
    const plan = await sdk.planUnpricedClose({ snap: unpriced as never, position, quoter, tradeFeeBps: 10 });
    const fee = (position.collateral * 10n + 9_999n) / 10_000n;
    expect(plan.feeCollateral).toBe(fee);
    expect(plan.sold).toBe(position.collateral - fee);
    const expected = await quoter.quote(market.pool, TOKEN, plan.sold);
    expect(plan.expectedOut).toBe(expected);
    expect(plan.minOut).toBe((expected * 9_970n) / 10_000n);
    expect(plan.args).toMatchObject({ collateralToSell: maxUint256, repayShares: position.borrowShares, withdrawRest: false, routeIn: plan.sold });
    expect(plan.args.minPriceX36).toBe((plan.minOut * ORACLE_PRICE_SCALE) / plan.sold);
    expect(plan.minReturned).toBe(plan.minOut - debt);

    // Through the account: a whole close, so the router sells its balance with the per-unit floor from the quote.
    const r = reduceOf(sdk.accountReduceTx({ deployment, market, account }, plan.args, plan.maxLossBps).data);
    expect(r.collateralToSell).toBe(maxUint256);
    expect(r.repayShares).toBe(maxUint256);
    expect(r.minLoanOut).toBe(1n);
    const swap = routerSwap(r.swap.data);
    expect(swap.settle).toBe(1n << 255n);
    expect(swap.minHopPriceX36).toBe(plan.args.minPriceX36);
  });

  it("takes the fee from the proceeds on an account before v9, and none on the wallet", async () => {
    const v8 = await sdk.planUnpricedClose({ snap: unpriced as never, position, quoter, tradeFeeBps: 10, accountVersion: 8 });
    expect(v8.feeCollateral).toBe(0n);
    expect(v8.sold).toBe(position.collateral);
    expect(v8.minReturned).toBe(v8.minOut - debt - (v8.minOut * 10n) / 10_000n);
    const wallet = await sdk.planUnpricedClose({ snap: unpriced as never, position, quoter });
    expect(wallet.feeCollateral).toBe(0n);
    expect(wallet.sold).toBe(position.collateral);
    // A wallet bundle withdraws the whole collateral and sells exactly the planned amount, the floor per unit too.
    const bundle = sdk.buildDeleverageBundle({ deployment, market, user: WALLET }, wallet.args);
    const callback = bundle.find((c) => decodeFunctionData({ abi: generalAdapter1Abi, data: c.data }).functionName === "morphoRepay")!;
    expect(callback).toBeDefined();
  });

  it("refuses a priced snapshot (planClose is the one, bounded by the oracle too), a vault market and a sale short of the debt", async () => {
    await expect(sdk.planUnpricedClose({ snap: priced as never, position, quoter })).rejects.toThrow(/planClose/);
    const vault = { ...unpriced, market: { ...market, vault: true } };
    await expect(sdk.planUnpricedClose({ snap: vault as never, position, quoter })).rejects.toThrow(/repaying from your wallet/);
    const deep = { ...position, debt: 6_000n * 10n ** 6n };
    await expect(sdk.planUnpricedClose({ snap: unpriced as never, position: deep, quoter })).rejects.toThrow(/repaying from your wallet/);
  });

  it("reads a position on such a snapshot", async () => {
    const { client } = stubClient({ price: reverts, position: [0n, 10n ** 18n, 30n * 10n ** 18n] });
    const snap = await readMarketSnapshot(client, d, nvda);
    const p = await readPosition(client, d, snap, WALLET);
    expect(p.collateral).toBe(30n * 10n ** 18n);
    expect(p.debt).toBeGreaterThan(0n);
  });
});
