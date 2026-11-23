/**
 * Account versions: v9 changes the open calldata (an LTV ceiling) and the chunk order shape, while v8 and v7.1
 * accounts stay live. Everything that encodes or decodes an account call picks the ABI by the holder's version.
 */
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  toFunctionSelector,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";
import {
  accountAbi,
  accountAbiFor,
  accountAbiV71,
  accountAbiV8,
  accountAbiV9,
  accountFactoryAbi,
  accountFactoryAbiFor,
  liveOrdersAbiFor,
} from "../src/abis";
import { accountOpenTx, predictAccount, readHolder, type AccountHolder } from "../src/account";
import { accountOpenChunkedTx, chunkOrdersFrom, decodeLiveOrders, readOrders, type ChunkPlan } from "../src/chunks";
import { getDeployment, poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const FACTORY = getAddress("0xfac0000000000000000000000000000000000fac");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770000000000000000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};

const deploymentAt = (version: number): SkateDeployment => ({
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ZERO,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: FACTORY, implementation: ZERO, version },
  previousAccounts: { factory: ZERO, implementation: ZERO, version: 8 },
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
});

const openArgs = {
  equityCollateral: 0n,
  equityLoan: 1_000_000_000n,
  borrowAssets: 2_000_000_000n,
  minCollateralOut: 13n * 10n ** 18n,
  minPriceX36: 1n,
  deadline: 1_790_000_600n,
  maxFeeBps: 10,
  maxLtv: 680_000_000_000_000_000n,
  // 3,000 USDG put in, less the 10 bps fee.
  routeIn: 2_997_000_000n,
};

describe("account ABIs by version", () => {
  const selector = (abi: readonly unknown[], name: string) => {
    const f = (abi as { type: string; name: string }[]).find((x) => x.type === "function" && x.name === name);
    return toFunctionSelector(f as never);
  };

  it("gives each version its own open and liveOrders, and shares the rest", () => {
    expect(accountAbiFor(12)).toBe(accountAbi);
    expect(accountAbiFor(9)).toBe(accountAbiV9);
    expect(accountAbiFor(8)).toBe(accountAbiV8);
    expect(accountAbiFor(7.1)).toBe(accountAbiV71);
    // v7 has v7.1's ABI, and the deploy scripts record 7.1 as 7 (uint256 versions).
    expect(accountAbiFor(7)).toBe(accountAbiV71);
    expect(() => accountAbiFor(6)).toThrow(/version 6/);
    for (const name of ["open", "openChunked"]) {
      const s = [accountAbi, accountAbiV8, accountAbiV71].map((abi) => selector(abi, name));
      expect(new Set(s).size, name).toBe(3);
    }
    // liveOrders() keeps its selector; what it returns grows.
    const orderFields = (abi: readonly unknown[]) =>
      (abi as { name?: string; outputs?: { components?: { components?: unknown[] }[] }[] }[]).find((x) => x.name === "liveOrders")!
        .outputs![1]!.components!.length;
    expect([accountAbi, accountAbiV8, accountAbiV71].map(orderFields)).toEqual([13, 11, 10]);
    for (const name of ["reduce", "repay", "setTrims", "cancelOrder", "authorizeSuccessor", "revokeSuccessor", "sweep", "trimsOff"]) {
      const s = [accountAbi, accountAbiV8, accountAbiV71].map((abi) => selector(abi, name));
      expect(new Set(s).size, name).toBe(1);
    }
    // v7.1 moved in without a fee cap; v8 and v9 take one.
    expect(selector(accountAbiV71, "migrate")).not.toBe(selector(accountAbiV8, "migrate"));
    expect(selector(accountAbi, "migrate")).toBe(selector(accountAbiV8, "migrate"));
    // The v8 open the testnet accounts run (0xd285314c, the selector the 2026-10-21 audit saw).
    expect(selector(accountAbiV8, "open")).toBe("0xd285314c");
  });

  it("knows v9's errors and the factory's new views", () => {
    const names = (abi: readonly unknown[]) => (abi as { name?: string }[]).map((x) => x.name);
    for (const e of ["NotAuthorized", "SessionClosed", "BadDelay", "NotKeeper", "PriceBehind", "LtvTooHigh", "RefundHeld"]) {
      expect(names(accountAbi), e).toContain(e);
    }
    for (const f of ["sessionClosed", "guardCount", "guardAt", "checkFiller", "moveTerms", "saleTerms", "feeTerms", "namesSuccessor"]) {
      expect(names(accountFactoryAbi), f).toContain(f);
    }
  });

  it("reads a v8 guard with the v8 factory ABI and a v9 guard with v9's", () => {
    const v8 = encodeAbiParameters(
      [{ type: "tuple", components: [{ type: "uint32[4]" }, { type: "uint16" }, { type: "uint128" }, { type: "bytes32" }] }],
      [[[1, 2, 3, 4], 300, 5n, `0x${"aa".repeat(32)}`]],
    );
    const v9 = encodeFunctionResult({
      abi: accountFactoryAbi,
      functionName: "guardOf",
      result: { maxAge: [1, 2, 3, 4], maxPremiumBps: 300, minChunk: 5n, poolId: `0x${"aa".repeat(32)}`, session: true, pauseProbe: false },
    });
    const decode = (version: number, data: Hex) =>
      decodeFunctionResult({ abi: accountFactoryAbiFor(version) as typeof accountFactoryAbi, functionName: "guardOf", data }) as {
        minChunk: bigint;
        session?: boolean;
      };
    expect(decode(8, v8).minChunk).toBe(5n);
    expect(decode(9, v9).session).toBe(true);
    expect(() => decode(9, v8)).toThrow();
  });
});

describe("opens by holder version", () => {
  it("adds the LTV ceiling for a v9 account", () => {
    const d = deploymentAt(9);
    const account: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true, version: 9 };
    const tx = accountOpenTx({ deployment: d, market, account }, openArgs, 180);
    const { functionName, args } = decodeFunctionData({ abi: accountAbi, data: tx.data });
    expect(functionName).toBe("open");
    expect((args![0] as { maxLtv: bigint }).maxLtv).toBe(openArgs.maxLtv);
  });

  it("keeps the v8 shape for a v8 account, wherever its version comes from", () => {
    const d = deploymentAt(8);
    for (const account of [
      { kind: "account", address: ACCOUNT, deployed: true, version: 8 },
      { kind: "account", address: ACCOUNT, deployed: true },
    ] as AccountHolder[]) {
      const tx = accountOpenTx({ deployment: d, market, account }, openArgs, 180);
      const { functionName, args } = decodeFunctionData({ abi: accountAbiV8, data: tx.data });
      expect(functionName).toBe("open");
      expect((args![0] as { maxFeeBps: number }).maxFeeBps).toBe(10);
      expect(() => decodeFunctionData({ abi: accountAbi, data: tx.data })).toThrow();
    }
  });

  it("refuses a buy on an account that isn't the current version, but lets collateral in", () => {
    const d = deploymentAt(9);
    const previous: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true, previous: true };
    expect(() => accountOpenTx({ deployment: d, market, account: previous }, openArgs, 180)).toThrow(/current account/);
    const add = { ...openArgs, equityCollateral: 5n, equityLoan: 0n, borrowAssets: 0n, minCollateralOut: 0n };
    const tx = accountOpenTx({ deployment: d, market, account: previous }, add, 0);
    expect((decodeFunctionData({ abi: accountAbiV8, data: tx.data }).args![0] as { depositCollateral: bigint }).depositCollateral).toBe(5n);
  });

  it("lets collateral into a v7.1 account recorded as version 7", () => {
    const d = { ...deploymentAt(9), previousAccounts: { factory: ZERO, implementation: ZERO, version: 7 } };
    const previous: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true, previous: true };
    const add = { ...openArgs, equityCollateral: 5n, equityLoan: 0n, borrowAssets: 0n, minCollateralOut: 0n };
    const tx = accountOpenTx({ deployment: d, market, account: previous }, add, 0);
    const { functionName, args } = decodeFunctionData({ abi: accountAbiV71, data: tx.data });
    expect(functionName).toBe("open");
    expect((args![0] as { depositCollateral: bigint }).depositCollateral).toBe(5n);
  });

  it("needs the ceiling on a v9 buy", () => {
    const d = deploymentAt(9);
    const account: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true, version: 9 };
    expect(() => accountOpenTx({ deployment: d, market, account }, { ...openArgs, maxLtv: undefined }, 180)).toThrow(/LTV ceiling/);
    expect(() => accountOpenTx({ deployment: d, market, account }, { ...openArgs, maxLtv: market.params.lltv + 1n }, 180)).toThrow(/LTV ceiling/);
  });

  it("puts the order's ceiling on a v9 first chunk", () => {
    const plan = {
      chunks: 3,
      first: { ...openArgs, maxLtv: undefined, routeIn: 2_997_000_000n },
      firstMaxLossBps: 180,
      rest: { depositLoan: 1n, borrowAssets: 2n, chunks: 2, maxOracleDeviationBps: 60, minInterval: 50, deadline: 1_790_100_000n, maxLtv: 700_000_000_000_000_000n },
    } as unknown as ChunkPlan;
    const v9 = accountOpenChunkedTx({ deployment: deploymentAt(9), market, account: { kind: "account", address: ACCOUNT, deployed: true, version: 9 } }, plan);
    const first9 = decodeFunctionData({ abi: accountAbi, data: v9.data }).args![0] as { maxLtv: bigint };
    expect(first9.maxLtv).toBe(plan.rest.maxLtv);
    const v8 = accountOpenChunkedTx({ deployment: deploymentAt(8), market, account: { kind: "account", address: ACCOUNT, deployed: true } }, plan);
    expect(decodeFunctionData({ abi: accountAbiV8, data: v8.data }).functionName).toBe("openChunked");
  });
});

describe("chunk orders by version", () => {
  const base = {
    market: market.params,
    loanLeft: 9n,
    borrowLeft: 18n,
    chunksLeft: 3,
    chunksTotal: 4,
    maxOracleDeviationBps: 60,
    minInterval: 50,
    lastFill: 1_790_000_000,
    deadline: 1_790_100_000,
    maxLtv: 700_000_000_000_000_000n,
  };
  const raw = {
    9: encodeFunctionResult({ abi: accountAbi, functionName: "liveOrders", result: [[market.id], [{ ...base, feeBps: 10, collateralAfter: 77n, guard: 2 }]] }),
    8: encodeFunctionResult({ abi: accountAbiV8, functionName: "liveOrders", result: [[market.id], [{ ...base, feeBps: 10 }]] }),
    7.1: encodeFunctionResult({ abi: accountAbiV71, functionName: "liveOrders", result: [[market.id], [base]] }),
  } as const;

  it("decodes each version's shape", () => {
    const d = deploymentAt(9);
    const v9 = decodeLiveOrders(9, raw[9], d)[0]!;
    expect(v9).toMatchObject({ market, loanLeft: 9n, chunksLeft: 3, feeBps: 10, collateralAfter: 77n, guard: 2 });
    const v8 = decodeLiveOrders(8, raw[8], d)[0]!;
    expect(v8).toMatchObject({ loanLeft: 9n, feeBps: 10 });
    expect(v8.collateralAfter).toBeUndefined();
    // v7.1 caps no fill's fee: the live fee applies, which the most a factory charges never undercuts.
    expect(decodeLiveOrders(7.1, raw[7.1], d)[0]).toMatchObject({ loanLeft: 9n, maxLtv: base.maxLtv, feeBps: 100 });
    expect(() => decodeLiveOrders(9, raw[8], d)).toThrow();
  });

  it("reads a v7.1 account recorded as version 7", async () => {
    const d = deploymentAt(9);
    expect(decodeLiveOrders(7, raw[7.1], d)[0]).toMatchObject({ loanLeft: 9n, feeBps: 100 });
    const client = {
      getCode: async () => "0x60" as Hex,
      readContract: async (a: { abi: typeof accountAbiV71; functionName: "liveOrders" }) =>
        decodeFunctionResult({ abi: a.abi, functionName: a.functionName, data: raw[7.1] }),
    };
    expect(await readOrders(client as never, d, ACCOUNT, 7)).toHaveLength(1);
  });

  it("maps a multicall's liveOrders results, each decoded with its version's ABI", () => {
    const d = deploymentAt(9);
    // What a multicall over many accounts hands back: the v8 accounts live on testnet now, in v9's place later.
    const two = encodeFunctionResult({
      abi: accountAbiV8,
      functionName: "liveOrders",
      result: [[market.id, market.id], [{ ...base, feeBps: 10 }, { ...base, feeBps: 7 }]],
    });
    const asMulticall = (version: number, data: Hex) =>
      decodeFunctionResult({ abi: liveOrdersAbiFor(version), functionName: "liveOrders", data });
    const orders = chunkOrdersFrom(8, asMulticall(8, two), d);
    expect(orders.map((o) => [o.feeBps, o.version, o.collateralAfter])).toEqual([
      [10, 8, undefined],
      [7, 8, undefined],
    ]);
    // v9's ABI can't read a v8 answer (a keeper reading with it sees no orders at all).
    expect(() => asMulticall(9, raw[8])).toThrow();
    expect(() => asMulticall(9, two)).toThrow();
    expect(chunkOrdersFrom(9, asMulticall(9, raw[9]), d)[0]).toMatchObject({ collateralAfter: 77n, guard: 2, version: 9 });
  });

  it("skips markets the deployment doesn't list", () => {
    const other = encodeFunctionResult({ abi: accountAbiV8, functionName: "liveOrders", result: [[`0x${"22".repeat(32)}`], [{ ...base, feeBps: 10 }]] });
    expect(decodeLiveOrders(8, other, deploymentAt(9))).toEqual([]);
  });

  it("reads an account's orders with its version's ABI", async () => {
    const d = deploymentAt(9);
    // Decodes a v8 account's answer with whatever ABI it's handed, as viem would.
    const client = {
      getCode: async () => "0x60" as Hex,
      readContract: async (a: { abi: typeof accountAbiV8; functionName: "liveOrders" }) =>
        decodeFunctionResult({ abi: a.abi, functionName: a.functionName, data: raw[8] }),
    };
    const orders = await readOrders(client as never, d, ACCOUNT, 8);
    expect(orders).toHaveLength(1);
    expect(orders[0]!.feeBps).toBe(10);
  });
});

describe("testnet deployment versions", () => {
  const d = getDeployment(46630);
  const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");

  it("names the current, previous and older account versions", () => {
    expect(d.accounts!.version).toBe(12);
    expect(d.previousAccounts!.version).toBe(11);
    expect(d.olderAccounts.map((a) => a.version)).toEqual([10, 9, 8, 7.1, 7, 6, 5, 4, 3]);
  });

  it("predicts each version's account as its factory's accountOf does", () => {
    // cast call <factory> "accountOf(address)(address)" 0x48b8…cF7 on Robinhood Chain testnet, 2026-10-21 (v9 2026-10-26,
    // v10 2026-10-29, v11 2026-10-31, v12 2026-11-08).
    expect(predictAccount(d.accounts!, owner)).toBe(getAddress("0x355A4968a378454d2399a4D4D5eE595BA6Fb633f"));
    expect(predictAccount(d.previousAccounts!, owner)).toBe(getAddress("0x17956B3aeb8720863b1aEc171976bf3f92A7f178"));
    expect(d.olderAccounts.map((a) => predictAccount(a, owner))).toEqual(
      [
        "0xB14559a5Ac30ad90B47C30A7E102DfA40f1E6c3B",
        "0x1B0F86feC1651b83A8d99AfFA677a78Fd214a92E",
        "0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2",
        "0xb36a94fB7bCfBf1ccD10C96C5E2e44BFfEcA59E3",
        "0x93DDe6AA4B1E4260ebe3F09EF933094B0f92Af9D",
        "0x64C2B82F525Cd8D14CC11CcA7B61C581A5bC8d05",
        "0xd01eFC65130c0B6992c11e0b52e736FB912988e0",
        "0x43bfA2e06b86c992bbAfE8a4e492C7D3cC2ABA99",
        "0xAAF13d82D1a17470916802985E37Fb27D1C9c478",
      ].map((a) => getAddress(a)),
    );
  });

  it("gives the holder its version", async () => {
    const client = { getCode: async () => "0x" as Hex };
    const h = await readHolder(client as never, d, owner);
    expect(h).toMatchObject({ kind: "account", deployed: false, version: d.accounts!.version });
  });
});
