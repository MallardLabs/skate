/**
 * Account v12: moving a whole position between two markets with the same collateral and loan token
 * (SkateAccountMoves.migrateMarket, reached through the account's fallback). Its ABI (checked against the compiled
 * contracts when they're built), the call builder, market keys and curators in the deployments, and the move in the
 * activity history.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeFunctionData,
  getAddress,

  toEventSelector,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { describe, expect, it } from "vitest";
import { toRawDeployment } from "../scripts/deployments-lib.mjs";
import {
  accountAbi,
  accountAbiFor,
  accountAbiV9,
  accountFactoryAbi,
  accountFactoryAbiFor,
  accountFactoryAbiV8,
  accountFactoryAbiV9,
  universalRouterAbi,
} from "../src/abis";
import { accountMigrateMarketTx, predictAccount, type AccountHolder, type MoveMarketArgs } from "../src/account";
import { applyMarketMoves, buildActivity, positionLeg, readActivity, type MarketMoveEvent, type MorphoEvent, type MorphoLog } from "../src/activity";
import {
  AmbiguousMarketError,
  findMarketById,
  getDeployment,
  getMarket,
  marketKey,
  marketLabel,
  moveTargets,
  poolKeyFor,
  toMarket,
  type RawDeployment,
  type SkateDeployment,
  type SkateMarket,
} from "../src/deployments";
import { TRIM_LINE_MARGIN } from "../src/plan";
import { type SignedAuthorization } from "../src/bundles";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const FACTORY = getAddress("0xfac0000000000000000000000000000000000fac");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const OWNER = getAddress("0x00000000000000000000000000000000000000a1");

const nvda = (key: string, lltv: bigint, id: string, curator?: string): SkateMarket => ({
  symbol: "NVDA",
  key,
  ...(curator && { curator }),
  id: `0x${id.repeat(32)}` as Hex,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
});
const base = nvda("NVDA", 770_000_000_000_000_000n, "11");
const galaxy = nvda("NVDA-galaxy", 625_000_000_000_000_000n, "22", "Galaxy");
const thesis = nvda("NVDA-thesis", 385_000_000_000_000_000n, "33", "Thesis");
const d12: SkateDeployment = {
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ZERO,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: FACTORY, implementation: ZERO, version: 12, moves: getAddress("0x0000000000000000000000000000000000000abc") },
  previousAccounts: { factory: getAddress("0xfac0000000000000000000000000000000000011"), implementation: ZERO, version: 11 },
  olderAccounts: [],
  vaultRouter: null,
  markets: [base, galaxy, thesis],
};
const ACCOUNT = predictAccount(d12.accounts!, OWNER);
const account: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true, version: 12 };

describe("v12 ABIs", () => {
  it("gates migrateMarket and the new moveTerms to v12", () => {
    expect(accountAbiFor(12)).toBe(accountAbi);
    expect(accountAbiFor(13)).toBe(accountAbi);
    expect(accountAbiFor(11)).toBe(accountAbiV9);
    expect(accountAbiFor(9)).toBe(accountAbiV9);
    expect(accountFactoryAbiFor(12)).toBe(accountFactoryAbi);
    expect(accountFactoryAbiFor(11)).toBe(accountFactoryAbiV9);
    expect(accountFactoryAbiFor(8)).toBe(accountFactoryAbiV8);
    const names = (abi: readonly { name?: string }[]) => abi.map((x) => x.name);
    for (const n of ["migrateMarket", "MOVES", "MarketMigrated", "MarketMismatch", "NotDelegated"]) {
      expect(names(accountAbi), n).toContain(n);
      expect(names(accountAbiV9), n).not.toContain(n);
    }
    const sig = (abi: Abi, name: string) => toFunctionSelector(abi.find((x): x is AbiFunction => x.type === "function" && x.name === name)!);
    expect(sig(accountFactoryAbi, "moveTerms")).toBe(
      toFunctionSelector("moveTerms((address,address,address,address,uint256),bytes32,address,address)"),
    );
    expect(sig(accountFactoryAbiV9, "moveTerms")).toBe(toFunctionSelector("moveTerms((address,address,address,address,uint256),address,address)"));
    // Everything an older account shares encodes the same under v12's ABI.
    for (const n of ["open", "openChunked", "migrate", "reduce", "repay", "setTrims", "liveOrders", "authorizeSuccessor"]) {
      expect(sig(accountAbi, n), n).toBe(sig(accountAbiV9, n));
    }
    expect(sig(accountAbi, "migrateMarket")).toBe(
      toFunctionSelector(
        "migrateMarket(((address,address,address,address,uint256),(address,address,address,address,uint256),address,((address,address,bool,uint256,uint256),(uint8,bytes32,bytes32)),((address,address,bool,uint256,uint256),(uint8,bytes32,bytes32)),uint16,uint256,uint256,uint256,uint256,uint16,uint64,uint256,(address,address,bool,bytes)))",
      ),
    );
  });

  // contracts/out is a build product (git-ignored): checked when the contracts are built.
  const out = (p: string) => join(root, "contracts/out", p);
  const built = existsSync(out("SkateAccount.sol/SkateAccount.json")) && existsSync(out("SkateAccountMoves.sol/SkateAccountMoves.json"));
  it.skipIf(!built)("matches the compiled account, moves module and factory", () => {
    const artifact = (p: string) => JSON.parse(readFileSync(out(p), "utf8")).abi as Abi;
    const compiled = [...artifact("SkateAccount.sol/SkateAccount.json"), ...artifact("SkateAccountMoves.sol/SkateAccountMoves.json")];
    const id = (x: Abi[number]) =>
      x.type === "function" ? `f:${toFunctionSelector(x)}` : x.type === "event" ? `e:${toEventSelector(x)}` : x.type === "error" ? `r:${toFunctionSelector(x as never)}` : "";
    const have = new Set(compiled.map(id));
    // The account's own errors only; the factory's reach it through the account but are the factory's to declare.
    const factory = artifact("SkateAccountFactory.sol/SkateAccountFactory.json");
    const factoryIds = new Set(factory.map(id));
    for (const x of accountAbi) {
      const k = id(x);
      expect(have.has(k) || (x.type === "error" && factoryIds.has(k)), `${x.type} ${"name" in x ? x.name : ""}`).toBe(true);
    }
    for (const x of accountFactoryAbi) {
      if (x.type !== "function") continue;
      expect(factoryIds.has(id(x)), x.name).toBe(true);
    }
    // The struct's fields, in order.
    const mm = compiled.find((x): x is AbiFunction => x.type === "function" && x.name === "migrateMarket")!;
    const ours = (accountAbi as Abi).find((x): x is AbiFunction => x.type === "function" && x.name === "migrateMarket")!;
    const fields = (f: AbiFunction) => (f.inputs[0] as unknown as { components: { name: string }[] }).components.map((c) => c.name);
    expect(fields(ours)).toEqual(fields(mm));
  });

  it("keeps the trim line margin the factory holds a move to", () => {
    const src = readFileSync(join(root, "contracts/src/SkateAccountFactory.sol"), "utf8");
    const m = src.match(/TRIM_LINE_MARGIN = ([\d.]+)e18;/);
    expect(m).not.toBeNull();
    expect(TRIM_LINE_MARGIN).toBe(BigInt(Math.round(Number(m![1]) * 1e6)) * 10n ** 12n);
  });
});

const args: MoveMarketArgs = {
  pullLoan: 5n,
  pullCollateral: 0n,
  sell: 0n,
  minLoanOut: 0n,
  minPriceX36: 0n,
  routeIn: 0n,
  maxOracleDeviationBps: 0,
  maxLtv: 330_000_000_000_000_000n,
  maxFeeBps: 0,
  deadline: 1_800_000_000n,
};
const signed = (isAuthorized: boolean, nonce: bigint): SignedAuthorization => ({
  authorization: { authorizer: OWNER, authorized: ACCOUNT, isAuthorized, nonce, deadline: 1_800_000_000n },
  signature: { v: 27, r: `0x${"01".repeat(32)}`, s: `0x${"02".repeat(32)}` },
});

describe("accountMigrateMarketTx", () => {
  const decode = (data: Hex) => decodeFunctionData({ abi: accountAbi, data });

  it("moves the account's own position with no signatures and no route", () => {
    const tx = accountMigrateMarketTx({ deployment: d12, account, from: galaxy, to: thesis }, args, { source: ACCOUNT });
    expect(tx.to).toBe(ACCOUNT);
    const { functionName, args: a } = decode(tx.data);
    expect(functionName).toBe("migrateMarket");
    const p = a![0] as Record<string, unknown> & { allow: SignedAuthorization; swap: { target: Address } };
    expect(p).toMatchObject({ from: galaxy.params, to: thesis.params, source: ACCOUNT, pullLoan: 5n, sell: 0n, maxLtv: args.maxLtv, maxFeeBps: 0 });
    expect(p.allow.authorization.authorizer).toBe(ZERO);
    expect(p.swap.target).toBe(ZERO);
  });

  it("carries the wallet's signatures, and deploys a new account in the same transaction", () => {
    const fresh = { ...account, deployed: false };
    const tx = accountMigrateMarketTx({ deployment: d12, account: fresh, from: base, to: thesis }, { ...args, maxFeeBps: 10 }, {
      source: OWNER,
      allow: signed(true, 4n),
      revoke: signed(false, 5n),
    });
    expect(tx.to).toBe(FACTORY);
    const inner = decodeFunctionData({ abi: accountFactoryAbi, data: tx.data }).args![0] as Hex;
    const p = decode(inner).args![0] as { source: Address; allow: SignedAuthorization; revoke: SignedAuthorization; maxFeeBps: number };
    expect(p.source).toBe(OWNER);
    expect(p.allow.authorization.nonce).toBe(4n);
    expect(p.revoke.authorization.isAuthorized).toBe(false);
    expect(p.maxFeeBps).toBe(10);
  });

  it("routes a sale through the target market's pool for exactly what it sells", () => {
    const sale = { ...args, sell: 10n ** 18n, routeIn: 10n ** 18n, minLoanOut: 170n * 10n ** 6n, minPriceX36: 10n ** 26n, maxOracleDeviationBps: 180, maxFeeBps: 10 };
    const tx = accountMigrateMarketTx({ deployment: d12, account, from: galaxy, to: thesis }, sale, { source: ACCOUNT });
    const p = decode(tx.data).args![0] as { swap: { target: Address; prefund: boolean; data: Hex }; maxOracleDeviationBps: number; minLoanOut: bigint };
    expect(p.swap.target).toBe(ROUTER);
    expect(p.swap.prefund).toBe(true);
    expect(p.maxOracleDeviationBps).toBe(180);
    expect(p.minLoanOut).toBe(170n * 10n ** 6n);
    expect(decodeFunctionData({ abi: universalRouterAbi, data: p.swap.data }).functionName).toBe("execute");
  });

  it("refuses an older account, signatures on the account's own position, and moving it onto its own market", () => {
    const ctx = { deployment: d12, account, from: galaxy, to: thesis };
    const old = { ...d12, accounts: { ...d12.accounts!, version: 11 } };
    expect(() => accountMigrateMarketTx({ ...ctx, deployment: old, account: { ...account, version: 11 } }, args, { source: ACCOUNT })).toThrow(
      /can't move a position between markets/,
    );
    expect(() => accountMigrateMarketTx({ ...ctx, account: { ...account, previous: true } }, args, { source: ACCOUNT })).toThrow(/current account/);
    expect(() => accountMigrateMarketTx(ctx, args, { source: ACCOUNT, allow: signed(true, 0n) })).toThrow(/no signatures/);
    expect(() => accountMigrateMarketTx({ ...ctx, to: galaxy }, args, { source: ACCOUNT })).toThrow(/already on this market/);
  });
});

describe("market keys and curators", () => {
  it("finds a market by key, by an unambiguous symbol, and refuses an ambiguous one", () => {
    expect(getMarket(d12, "nvda-galaxy")).toBe(galaxy);
    // "NVDA" is the 77% market's key: a symbol lookup finds the market it always did.
    expect(getMarket(d12, "NVDA")).toBe(base);
    const curated = { markets: [galaxy, thesis] };
    expect(() => getMarket(curated, "NVDA")).toThrow(AmbiguousMarketError);
    expect(() => getMarket(curated, "NVDA")).toThrow(/NVDA-galaxy, NVDA-thesis/);
    expect(() => getMarket(d12, "TSLA")).toThrow(/Unknown market/);
    expect(findMarketById(d12, thesis.id.toUpperCase())).toBe(thesis);
    expect(marketKey({ symbol: "MSTR" })).toBe("MSTR");
    expect(marketLabel(galaxy)).toBe("NVDA Galaxy");
    expect(marketLabel(base)).toBe("NVDA");
  });

  it("lists the markets a position can move to: same collateral and loan token, not itself", () => {
    const tsla = { ...thesis, key: "TSLA", id: `0x${"44".repeat(32)}` as Hex, params: { ...thesis.params, collateralToken: USDG } };
    expect(moveTargets({ markets: [...d12.markets, tsla] }, galaxy)).toEqual([base, thesis]);
  });

  /** The testnet file, its big numbers kept as strings. */
  const readFile46630 = () =>
    JSON.parse(readFileSync(join(root, "contracts/deployments/46630.json"), "utf8").replace(/:\s*(\d{16,})/g, ': "$1"'));
  /** The same file as a pre-v12 deploy wrote it: no curated markets, no market keys, no moves module. */
  const preV12 = (file: Record<string, unknown> & { markets: Record<string, Record<string, unknown>> }) => {
    const { accountMoves: _moves, ...rest } = file;
    const markets = Object.fromEntries(
      Object.entries(file.markets)
        .filter(([key, m]) => !m.curator && key === m.symbol)
        .map(([key, { key: _key, ...m }]) => [key, m]),
    );
    return { ...rest, accountVersion: 11, markets };
  };

  it("generates keys, curators and the moves module from a deployment file, and older files as before", () => {
    const file = readFile46630();
    const older = preV12(file);
    const before = toRawDeployment("46630.json", older);
    expect(before.markets.every((m) => m.key === undefined && m.curator === undefined)).toBe(true);
    expect(before.accountMoves).toBeUndefined();
    const nv = older.markets.NVDA!;
    const v12 = {
      ...older,
      accountVersion: 12,
      accountMoves: "0x0000000000000000000000000000000000000abc",
      markets: {
        ...older.markets,
        "NVDA-thesis": { ...nv, key: "NVDA-thesis", curator: "Thesis", id: `0x${"33".repeat(32)}`, lltv: "385000000000000000" },
        "NVDA-galaxy": { ...nv, key: "NVDA-galaxy", curator: "Galaxy", id: `0x${"22".repeat(32)}`, lltv: "625000000000000000" },
      },
    };
    const raw = toRawDeployment("46630.json", v12) as RawDeployment;
    expect(raw.accountVersion).toBe(12);
    expect(raw.accountMoves).toBe("0x0000000000000000000000000000000000000abc");
    // Same symbol, sorted by key after it: the base market keeps its place.
    expect(raw.markets.filter((m) => m.symbol === "NVDA").map((m) => [m.key, m.curator])).toEqual([
      [undefined, undefined],
      ["NVDA-galaxy", "Galaxy"],
      ["NVDA-thesis", "Thesis"],
    ]);
    const markets = raw.markets.map((m) => toMarket(raw, m));
    expect(markets.filter((m) => m.symbol === "NVDA").map((m) => m.key)).toEqual(["NVDA", "NVDA-galaxy", "NVDA-thesis"]);
    expect(markets.find((m) => m.key === "NVDA-galaxy")!.curator).toBe("Galaxy");
    expect(markets.find((m) => m.key === "NVDA")!.curator).toBeUndefined();
    // A key that disagrees with its entry's name, or two keys a lookup can't tell apart, is refused.
    expect(() => toRawDeployment("46630.json", { ...v12, markets: { ...v12.markets, x: { ...nv, key: "y" } } })).toThrow(/says its key is y/);
    expect(() => toRawDeployment("46630.json", { ...v12, markets: { ...v12.markets, "nvda-GALAXY": { ...nv } } })).toThrow(/two markets/);
    // The real file reads the same way: a base market that names its own key keeps no key of its own.
    const real = toRawDeployment("46630.json", file) as RawDeployment;
    const realBase = real.markets.filter((m) => m.symbol === "NVDA")[0]!;
    expect([realBase.key, realBase.curator]).toEqual([undefined, undefined]);
    for (const m of real.markets.filter((m) => m.key !== undefined)) expect(m.curator, m.key).toBeDefined();
  });

  it("gives every deployed market a key, and the deployment its moves module when it has one", () => {
    const file = readFile46630();
    const d = getDeployment(46630);
    expect(d.markets.map((m) => m.key).sort()).toEqual(Object.keys(file.markets).sort());
    // A curated market is keyed apart from its symbol and names its curator; a symbol's own market names none.
    for (const m of d.markets) expect(m.key === m.symbol, m.key).toBe(m.curator === undefined);
    expect(d.markets.filter((m) => m.symbol === "NVDA").map((m) => [m.key, m.curator, m.params.lltv])).toEqual([
      ["NVDA", undefined, 770_000_000_000_000_000n],
      ["NVDA-galaxy", "Galaxy", 625_000_000_000_000_000n],
      ["NVDA-thesis", "Thesis", 385_000_000_000_000_000n],
    ]);
    expect(getMarket(d, "NVDA").key).toBe("NVDA");
    expect(d.accounts?.moves ?? null).toBe(file.accountMoves ? getAddress(file.accountMoves) : null);
  });
});

describe("a move between markets in the activity", () => {
  let block = 100n;
  let tx = 0;
  const E18 = 10n ** 18n;
  const USD = 10n ** 6n;
  const SH = 10n ** 12n;
  const txLogs = (...logs: (MorphoEvent & { holder: Address })[]): MorphoLog[] => {
    block += 10n;
    const txHash = `0x${(++tx).toString(16).padStart(64, "0")}` as Hex;
    return logs.map((l, i) => ({ ...l, txHash, blockNumber: block, logIndex: i }) as MorphoLog);
  };
  const markets = [base, galaxy, thesis];

  it("folds the close on `from` and the open on `to` into one move with the account's figures", () => {
    const logs = [
      ...txLogs(
        { event: "SupplyCollateral", id: galaxy.id, assets: 10n * E18, holder: ACCOUNT },
        { event: "Borrow", id: galaxy.id, assets: 1000n * USD, shares: 1000n * SH, holder: ACCOUNT },
      ),
      // migrateMarket from the account's own Galaxy position to Thesis, selling 2.5 NVDA on the way.
      ...txLogs(
        { event: "Repay", id: galaxy.id, assets: 1000n * USD, shares: 1000n * SH, holder: ACCOUNT },
        { event: "WithdrawCollateral", id: galaxy.id, assets: 10n * E18, holder: ACCOUNT },
        { event: "SupplyCollateral", id: thesis.id, assets: 75n * E18 / 10n, holder: ACCOUNT },
        { event: "Borrow", id: thesis.id, assets: 552n * USD, shares: 552n * SH, holder: ACCOUNT },
      ),
    ];
    const txHash = logs.at(-1)!.txHash;
    const event: MarketMoveEvent = {
      account: ACCOUNT,
      fromId: galaxy.id,
      toId: thesis.id,
      source: ACCOUNT,
      collateral: 10n * E18,
      debt: 1000n * USD,
      sold: 25n * E18 / 10n,
      received: 448n * USD,
      pulledLoan: 0n,
      pulledCollateral: 0n,
      borrowed: 552n * USD,
      txHash,
    };
    const items = applyMarketMoves(buildActivity(logs, markets), [event], markets);
    expect(items.map((i) => [i.kind, i.market?.key])).toEqual([
      ["open", "NVDA-galaxy"],
      ["move", "NVDA-thesis"],
    ]);
    const move = items[1]!;
    expect(move.from).toBe(ACCOUNT);
    expect(move.fromMarket).toBe(galaxy);
    expect(move.marketMove).toMatchObject({ fromKey: "NVDA-galaxy", toKey: "NVDA-thesis", sold: 25n * E18 / 10n, received: 448n * USD, borrowed: 552n * USD });
    // `before` is the position it came from; `after` the one it is now.
    expect(move.before).toEqual({ collateral: 10n * E18, borrowShares: 1000n * SH });
    expect(move.after).toEqual({ collateral: 75n * E18 / 10n, borrowShares: 552n * SH });
    // The Thesis position's history follows the move back to its open on Galaxy.
    const newestFirst = [...items].reverse();
    expect(positionLeg(newestFirst, thesis, ACCOUNT).map((i) => i.kind)).toEqual(["open", "move"]);
    // Galaxy's position ended with the move: nothing after it belongs to a Galaxy position opened since.
    const reopened = buildActivity(
      [
        ...logs,
        ...txLogs(
          { event: "SupplyCollateral", id: galaxy.id, assets: E18, holder: ACCOUNT },
          { event: "Borrow", id: galaxy.id, assets: 50n * USD, shares: 50n * SH, holder: ACCOUNT },
        ),
      ],
      markets,
    );
    const again = applyMarketMoves(reopened, [event], markets).reverse();
    expect(positionLeg(again, galaxy, ACCOUNT).map((i) => i.kind)).toEqual(["open"]);
    expect(positionLeg(again, galaxy, ACCOUNT)[0]!.after).toEqual({ collateral: E18, borrowShares: 50n * SH });
  });

  it("reads MarketMigrated from a v12 account", async () => {
    const asked: string[] = [];
    const d = { ...getDeployment(46630), accounts: { ...getDeployment(46630).accounts!, version: 12 } };
    const m = d.markets[0]!;
    const other = { ...m, key: `${m.symbol}-other`, id: `0x${"77".repeat(32)}` as Hex };
    const dd = { ...d, markets: [...d.markets, other] };
    const acct = predictAccount(dd.accounts, OWNER);
    const h = `0x${"ab".repeat(32)}` as Hex;
    const B = BigInt(dd.deployedAtBlock) + 10n;
    const logs = [
      { address: dd.morpho, eventName: "Repay", args: { id: m.id, caller: acct, onBehalf: acct, assets: 1n, shares: 1n } },
      { address: dd.morpho, eventName: "WithdrawCollateral", args: { id: m.id, caller: acct, onBehalf: acct, receiver: acct, assets: 5n } },
      { address: dd.morpho, eventName: "SupplyCollateral", args: { id: other.id, caller: acct, onBehalf: acct, assets: 5n } },
      { address: dd.morpho, eventName: "Borrow", args: { id: other.id, caller: acct, onBehalf: acct, receiver: acct, assets: 1n, shares: 1n } },
      {
        address: acct,
        eventName: "MarketMigrated",
        args: { from: m.id, to: other.id, source: acct, collateral: 5n, debt: 1n, collateralSold: 0n, loanReceived: 0n, loanPulled: 0n, collateralPulled: 0n, borrowed: 1n },
      },
    ].map((l, i) => ({ ...l, transactionHash: h, blockNumber: B, logIndex: i }));
    const client = {
      chain: { id: 46630 },
      getBlockNumber: async () => B + 10n,
      getBlock: async () => ({ timestamp: 1_700_000_000n }),
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "feeRecipient") return ZERO;
        if (functionName === "PRE_LIQUIDATION_FACTORY") return ZERO;
        throw new Error(`unexpected read ${functionName}`);
      },
      // A read this short asks with lists (scanLogs): any of the addresses, events and arg values.
      getLogs: async (q: { address: Address | Address[]; event?: { name: string }; events?: { name: string }[]; args?: Record<string, unknown> }) => {
        const events = q.events ?? [q.event!];
        asked.push(...events.map((e) => e.name));
        const anyOf = (want: unknown, got: unknown) => [want].flat().some((w) => String(w).toLowerCase() === String(got).toLowerCase());
        return logs.filter(
          (l) =>
            anyOf(q.address, l.address) &&
            events.some((e) => e.name === l.eventName) &&
            Object.entries(q.args ?? {}).every(([k, v]) => anyOf(v, (l.args as Record<string, unknown>)[k])),
        );
      },
    } as unknown as PublicClient;
    // A transaction's first fold, then the move.
    const items = await readActivity(client, dd, OWNER, { account: acct, toBlock: B + 10n });
    expect(asked.filter((n) => n === "MarketMigrated")).toHaveLength(1);
    expect(items.map((i) => [i.kind, i.market?.key, i.fromMarket?.key])).toEqual([["move", other.key, m.key]]);
    expect(items[0]!.marketMove?.borrowed).toBe(1n);
  });
});

