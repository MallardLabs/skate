/**
 * A wallet's positions, one row per holder (A:F-04, B:L-17, B:L-18, A:H671, A:H672, A:H675, A:H676, A:H674, B:I-3):
 * the current account's view is always there (new money goes there), and every other non-empty holder (the previous
 * account, older accounts, the wallet) gets its own row with its own fee, never hidden behind dust in another holder.
 */
import {
  accountAbi,
  deployments,
  getMarket,
  holdersOf,
  marketKey,
  morphoAbi,
  predictAccount,
  usdToOraclePrice,
  type Holding,
  type HolderRef,
  type MarketHoldings,
  type MarketSnapshot,
  type SkateMarket,
} from "@skate/sdk";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  ContractFunctionZeroDataError,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  type Address,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";
import { fakeChain } from "./chain.testkit";
import { belongsTo, exitFeeBps, freshFeeBps, keepForSameWallet, openViews, toViews, watchViews, type MarketViews } from "./skate";

const d = deployments[46630]!;
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const other = getAddress("0x00000000000000000000000000000000000Ab0de");
const nvda = getMarket(d, "NVDA");
const mstr = getMarket(d, "MSTR");
const refs = holdersOf(d, owner);
const ref = (role: HolderRef["role"], version?: number) => refs.find((r) => r.role === role && (version === undefined || r.version === version))!;
const E18 = 10n ** 18n;

const snapOf = (market: SkateMarket, price = 180) =>
  ({
    market,
    oraclePrice: usdToOraclePrice(market, price),
    priceUsd: price,
    tradeFeeBps: 10,
    state: { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 10n ** 13n, totalBorrowShares: 10n ** 19n, lastUpdate: 0n, fee: 0n },
  }) as unknown as MarketSnapshot;

const holding = (r: HolderRef, collateral: bigint, debt: bigint, fee: number | null, deployed = true): Holding => ({
  ref: r,
  holder:
    r.role === "wallet"
      ? { kind: "wallet", address: r.address }
      : { kind: "account", address: r.address, deployed, version: r.version!, ...(r.role === "previous" && { previous: true }) },
  position: { collateral, borrowShares: debt * 10n ** 6n, debt },
  tradeFeeBps: fee,
});

const market = (m: SkateMarket, current: Holding, others: Holding[] = [], unreadable: HolderRef[] = [], price?: number): MarketHoldings<MarketSnapshot> => ({
  market: m,
  snap: snapOf(m, price),
  current,
  others,
  unreadable,
});

describe("one row per holder (A:F-04, B:L-17)", () => {
  it("keeps a wallet position beside 1 wei of dust in the current account (M1)", () => {
    const views = toViews([market(nvda, holding(ref("current"), 1n, 0n, 10), [holding(ref("wallet"), 12n * E18, 1_000_000_000n, 0)])]);
    const rows = openViews(views);
    expect(rows.map((v) => [v.key, v.role])).toEqual([
      ["NVDA", "current"],
      ["NVDA:wallet", "wallet"],
    ]);
    expect(rows[1]!.position.collateral).toBe(12n * E18);
    // New money still goes to the current account.
    expect(views[0]!.current.holder.address).toBe(predictAccount(d.accounts!, owner));
  });

  it("shows a previous-account position beside an empty current account (M2)", () => {
    const views = toViews([market(mstr, holding(ref("current"), 0n, 0n, 10), [holding(ref("previous"), 3n * E18, 200_000_000n, 0)])]);
    expect(views[0]!.current.key).toBe("MSTR");
    expect(openViews(views).map((v) => v.key)).toEqual(["MSTR:previous"]);
    expect(openViews(views)[0]!.holder).toMatchObject({ kind: "account", previous: true, version: d.previousAccounts!.version });
  });

  it("keys older accounts by version, and keeps each holder's own fee (B:I-3, A:H671)", () => {
    const views = toViews([
      market(nvda, holding(ref("current"), 5n * E18, 100n, 10), [
        holding(ref("previous"), E18, 0n, 25),
        holding(ref("older", 6), E18, 0n, null),
        holding(ref("wallet"), E18, 0n, 0),
      ]),
    ]);
    expect(openViews(views).map((v) => [v.key, v.tradeFeeBps])).toEqual([
      ["NVDA", 10],
      ["NVDA:previous", 25],
      ["NVDA:v6", null],
      ["NVDA:wallet", 0],
    ]);
  });

  it("only the current holder takes new money", async () => {
    const { canAdd } = await import("./skate");
    const views = toViews([market(nvda, holding(ref("current"), E18, 0n, 10), [holding(ref("previous"), E18, 0n, 0), holding(ref("wallet"), E18, 0n, 0)])]);
    expect([views[0]!.current, ...views[0]!.others].map(canAdd)).toEqual([true, false, false]);
  });
});

describe("what each holder can do here (B:L-18, A:H672, A:H675)", () => {
  it("adds only on the current account, exits wherever the app can encode them", async () => {
    const { exitsHere } = await import("./skate");
    const views = toViews([
      market(nvda, holding(ref("current"), 0n, 0n, 10, false), [
        holding(ref("previous"), E18, 0n, 0),
        holding(ref("older", 7), E18, 0n, 0),
        holding(ref("older", 6), E18, 0n, null),
        holding(ref("wallet"), E18, 0n, 0),
      ]),
      market(mstr, holding(ref("current"), E18, 0n, 10), [holding(ref("previous"), 1n, 0n, 0, false)]),
    ]);
    const all = views.flatMap((m) => [m.current, ...m.others]);
    expect(all.map((v) => [v.key, exitsHere(v)])).toEqual([
      // The current account deploys on its first trade, so it acts even before.
      ["NVDA", true],
      ["NVDA:previous", true],
      ["NVDA:v7", true],
      // Before v7: no ABI here.
      ["NVDA:v6", false],
      ["NVDA:wallet", true],
      ["MSTR", true],
      // Someone's dust on an old account that was never deployed: nothing to act through.
      ["MSTR:previous", false],
    ]);
  });

  it("plans each holder with its own fee and version", async () => {
    const { feeOptions } = await import("./skate");
    const [m] = toViews([market(nvda, holding(ref("current"), E18, 0n, 10), [holding(ref("previous"), E18, 0n, 25), holding(ref("older", 6), E18, 0n, null), holding(ref("wallet"), E18, 0n, 0)])]);
    expect([m!.current, ...m!.others].map((v) => feeOptions(v))).toEqual([
      { tradeFeeBps: 10, accountVersion: d.accounts!.version },
      { tradeFeeBps: 25, accountVersion: d.previousAccounts!.version },
      { tradeFeeBps: 0, accountVersion: 6 },
      { tradeFeeBps: 0 },
    ]);
  });

  it("reads an older account's fee from its own factory, fresh", async () => {
    const { freshFeeBps } = await import("./skate");
    const [m] = toViews([market(nvda, holding(ref("current"), E18, 0n, 10), [holding(ref("previous"), E18, 0n, 0), holding(ref("older", 6), E18, 0n, null), holding(ref("wallet"), E18, 0n, 0)])]);
    const asked: string[] = [];
    const client = {
      readContract: async ({ address, functionName }: { address: Address; functionName: string }) => {
        asked.push(`${functionName}@${address}`);
        return 30;
      },
    } as never;
    const fresh = { tradeFeeBps: 12, timestamp: 0n };
    expect(await Promise.all([m!.current, ...m!.others].map((v) => freshFeeBps(client, v, fresh)))).toEqual([12, 30, 0, 0]);
    expect(asked).toEqual([`feeBps@${d.previousAccounts!.factory}`]);
  });
});

describe("the liquidation watcher sees every holder", () => {
  it("watches the holder closest to liquidation in each market", () => {
    // The wallet's NVDA borrows far more against the same price: it is the one to watch.
    const views = toViews([
      market(nvda, holding(ref("current"), 10n * E18, 100_000_000n, 10), [holding(ref("wallet"), 10n * E18, 1_300_000_000n, 0)]),
      market(mstr, holding(ref("current"), 0n, 0n, 10)),
    ]);
    expect(watchViews(views).map((v) => v.key)).toEqual(["NVDA:wallet", "MSTR"]);
  });

  it("leaves out a market with a holder it couldn't read, so its alert state stays as it is", () => {
    const views = toViews([market(nvda, holding(ref("current"), E18, 1_000_000n, 10), [], [ref("wallet")])]);
    expect(watchViews(views)).toEqual([]);
  });
});

describe("a wallet switch never shows the last wallet's positions (A:H674)", () => {
  const key = (address: Address) => ["skate", 46630, "positions", address, 1] as const;
  const viewsFor = (address: Address): MarketViews[] => toViews([market(nvda, holding({ ...ref("current"), address }, E18, 0n, 10))]);

  it("keeps the last data as a placeholder only for the same wallet on the same chain", async () => {
    const qc = new QueryClient();
    const opts = (address: Address, tick: number, enabled: boolean, settle = true) => ({
      queryKey: [...key(address), tick],
      enabled,
      placeholderData: keepForSameWallet(46630, address),
      queryFn: () => (settle ? Promise.resolve(viewsFor(address)) : new Promise<MarketViews[]>(() => {})),
    });
    const obs = new QueryObserver(qc, opts(owner, 1, true));
    const unsub = obs.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(obs.getCurrentResult().data?.[0]!.current.holder.address).toBe(owner);
    // Same wallet, a fresh key (new snapshots): the old views stay up while the new ones load.
    obs.setOptions(opts(owner, 2, true, false));
    expect(obs.getCurrentResult().isPlaceholderData).toBe(true);
    // Another wallet, disabled while its holder loads, then fetching: nothing from the last one.
    obs.setOptions(opts(other, 2, false));
    expect(obs.getCurrentResult().data).toBeUndefined();
    obs.setOptions(opts(other, 2, true, false));
    expect(obs.getCurrentResult().data).toBeUndefined();
    expect(obs.getCurrentResult().isPlaceholderData).toBe(false);
    unsub();
  });

  it("knows which holders belong to the connected wallet", () => {
    expect(belongsTo(d, owner, { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true })).toBe(true);
    expect(belongsTo(d, owner, { kind: "wallet", address: owner })).toBe(true);
    expect(belongsTo(d, other, { kind: "account", address: predictAccount(d.accounts!, owner), deployed: true })).toBe(false);
  });
});

describe("permissions left on are offered back (B:L-16, B:L-20, A:H660, B:L-15)", () => {
  const current = ref("current").address;
  const previous = ref("previous").address;
  const none = { walletTo: [], adapter: false, successors: [] };
  /** Holdings with these priced views and nothing on a market without a price. */
  const held = (views: MarketViews[]) => ({ views, unpriced: [], unpricedUnread: [], unreadMarkets: [] as string[] });

  it("offers turning off a wallet permission the account kept", async () => {
    const { permissionOffers } = await import("./skate");
    const views = toViews([market(nvda, holding(ref("current"), E18, 0n, 10))]);
    expect(permissionOffers({ ...none, walletTo: [current] }, held(views), d)).toEqual([{ kind: "account", account: current }]);
  });

  it("offers turning off Morpho's adapter once the wallet holds nothing", async () => {
    const { permissionOffers } = await import("./skate");
    const empty = toViews([market(nvda, holding(ref("current"), E18, 0n, 10))]);
    expect(permissionOffers({ ...none, adapter: true }, held(empty), d)).toEqual([{ kind: "adapter" }]);
    // Still a wallet position: its bundles need the adapter.
    const wallet = toViews([market(nvda, holding(ref("current"), E18, 0n, 10), [holding(ref("wallet"), E18, 0n, 0)])]);
    expect(permissionOffers({ ...none, adapter: true }, held(wallet), d)).toEqual([]);
  });

  it("offers taking a successor's permission back only after the old account's last market moved", async () => {
    const { permissionOffers } = await import("./skate");
    const grant = { from: previous, to: current };
    // NVDA moved, MSTR still in the old account: the next move needs the permission, so nothing's offered.
    const midway = toViews([
      market(nvda, holding(ref("current"), E18, 0n, 10)),
      market(mstr, holding(ref("current"), 0n, 0n, 10), [holding(ref("previous"), E18, 0n, 0)]),
    ]);
    expect(permissionOffers({ ...none, successors: [grant] }, held(midway), d)).toEqual([]);
    const done = toViews([market(nvda, holding(ref("current"), E18, 0n, 10)), market(mstr, holding(ref("current"), E18, 0n, 10))]);
    expect(permissionOffers({ ...none, successors: [grant] }, held(done), d)).toEqual([{ kind: "successor", from: previous, to: current }]);
  });

  it("offers nothing while a market's holders couldn't be read", async () => {
    const { permissionOffers } = await import("./skate");
    const views = toViews([market(nvda, holding(ref("current"), E18, 0n, 10), [], [ref("previous")])]);
    expect(permissionOffers({ walletTo: [], adapter: true, successors: [{ from: previous, to: current }] }, held(views), d)).toEqual([]);
  });

  it("counts a position on a market with no price as held, and an unread one there as unknown (N-8)", async () => {
    const { permissionOffers, readMarkets, splitHoldings } = await import("./skate");
    const reads = await readMarkets(fakeChain({ oracleReverts: ["NVDA"] }).client, d);
    const grant = { from: previous, to: current };
    // The old account's last market and the wallet's only position are on NVDA, which has no price.
    const h = splitHoldings([
      { ...market(nvda, holding(ref("current"), 0n, 0n, 10), [holding(ref("previous"), E18, 0n, 0), holding(ref("wallet"), E18, 0n, 0)]), snap: reads.unpriced.NVDA! },
      market(mstr, holding(ref("current"), E18, 0n, 10)),
    ]);
    expect(permissionOffers({ ...none, adapter: true, successors: [grant] }, h, d)).toEqual([]);
    expect(permissionOffers({ ...none, adapter: true, successors: [grant] }, { ...h, unpriced: [], unpricedUnread: ["NVDA"] }, d)).toEqual([]);
    expect(permissionOffers({ ...none, adapter: true, successors: [grant] }, { ...h, unpriced: [] }, d)).toEqual([{ kind: "adapter" }, { kind: "successor", ...grant }]);
  });

  it("offers nothing while a market has never been read: a position there may need them (R-1)", async () => {
    const { permissionOffers } = await import("./skate");
    const grant = { from: previous, to: current };
    // MSTR's first read failed, so no holder's position there was read: the old account may still hold it.
    const views = toViews([market(nvda, holding(ref("current"), E18, 0n, 10))]);
    expect(permissionOffers({ ...none, adapter: true, successors: [grant] }, { ...held(views), unreadMarkets: ["MSTR"] }, d)).toEqual([]);
    expect(permissionOffers({ ...none, adapter: true, successors: [grant] }, held(views), d)).toEqual([{ kind: "adapter" }, { kind: "successor", ...grant }]);
  });
});

describe("reading the permissions left on", () => {
  it("finds a wallet grant, the adapter, and an old account's grant to its successor", async () => {
    const { readPermissions } = await import("./skate");
    const current = ref("current").address;
    const previous = ref("previous").address;
    const v4 = ref("older", 4).address;
    const client = {
      readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly Address[] }) => {
        if (functionName === "successor") {
          if (address === previous) return current;
          if (address === v4) throw new ContractFunctionZeroDataError({ functionName: "successor" });
          return "0x0000000000000000000000000000000000000000";
        }
        const [from, to] = args!;
        return (from === owner && (to === current || to === d.generalAdapter1)) || (from === previous && to === current);
      },
    } as never;
    expect(await readPermissions(client, d, owner)).toEqual({ walletTo: [current], adapter: true, successors: [{ from: previous, to: current }], unknown: false });
  });
});

describe("a successor read the contract didn't answer is unknown, not none (2026-10-29 final F-10, round 3)", () => {
  const old = refs.filter((r) => r.role === "previous" || r.role === "older");
  const previous = ref("previous").address;
  const current = ref("current").address;
  /**
   * A client through viem's own error handling: every old account's successor() is `successor` (a value to return,
   * or an RPC error to throw), and Morpho grants every successor permission asked about, so a successor read as none
   * hides a grant that is on.
   */
  const client = (successor: (address: Address) => Hex | { code: number; message: string; data?: Hex }) =>
    createPublicClient({
      chain: { id: 46630 } as never,
      transport: custom(
        {
          async request({ method, params }: { method: string; params: unknown[] }) {
            if (method === "eth_chainId") return "0xb626";
            const call = params[0] as { to: Address; data: Hex };
            if (old.some((r) => r.address.toLowerCase() === call.to.toLowerCase())) {
              const a = successor(getAddress(call.to));
              if (typeof a === "string") return a;
              throw Object.assign(new Error(a.message), a);
            }
            const { functionName, args } = decodeFunctionData({ abi: morphoAbi, data: call.data });
            const on = functionName === "isAuthorized" && args[0] !== owner;
            return encodeFunctionResult({ abi: morphoAbi, functionName: "isAuthorized", result: on });
          },
        },
        { retryCount: 0 },
      ),
    }) as never;
  const toCurrent = (a: Address) => (a === previous ? encodeFunctionResult({ abi: accountAbi, functionName: "successor", result: current }) : "0x");

  for (const [code, message] of [
    [-32005, "limit exceeded"],
    [-32000, "header not found"],
    [-32603, "internal error"],
  ] as const) {
    it(`marks the state unknown when successor() fails with ${code} (${message})`, async () => {
      const { readPermissions } = await import("./skate");
      const s = await readPermissions(client((a) => (a === previous ? { code, message } : toCurrent(a))), d, owner);
      expect(s).toMatchObject({ successors: [], unknown: true });
    });
  }

  it("reads a contract's answer as none: no code, a revert with data, or the zero address", async () => {
    const { readPermissions } = await import("./skate");
    const reverted = encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ type: "string" }] }], errorName: "Error", args: ["nope"] });
    const zero = encodeFunctionResult({ abi: accountAbi, functionName: "successor", result: "0x0000000000000000000000000000000000000000" });
    for (const answer of ["0x" as const, { code: 3, message: "execution reverted: nope", data: reverted }, zero]) {
      const s = await readPermissions(client((a) => (a === previous ? answer : "0x")), d, owner);
      expect(s).toEqual({ walletTo: [], adapter: false, successors: [], unknown: false });
    }
    // The grant itself still reads.
    expect(await readPermissions(client(toCurrent), d, owner)).toEqual({ walletTo: [], adapter: false, successors: [{ from: previous, to: current }], unknown: false });
    // A v3 account has no successor(): it isn't asked, so its bare revert can't make the state unknown for good.
    const v3 = ref("older", 3).address;
    const asked: Address[] = [];
    const bare = { code: 3, message: "execution reverted" };
    const s = await readPermissions(client((a) => (asked.push(a), a === v3 ? bare : "0x")), d, owner);
    expect(asked).not.toContain(v3);
    expect(s.unknown).toBe(false);
  });

  it("counts a revert with no data as unknown", async () => {
    const { readPermissions } = await import("./skate");
    const s = await readPermissions(client((a) => (a === previous ? { code: 3, message: "execution reverted" } : "0x")), d, owner);
    expect(s.unknown).toBe(true);
  });

  it("counts a node's internal error with free text for data as unknown", async () => {
    const { readPermissions } = await import("./skate");
    const text = { code: -32603, message: "internal error", data: "upstream request timed out" as Hex }; // not hex, on purpose
    const s = await readPermissions(client((a) => (a === previous ? text : "0x")), d, owner);
    expect(s.unknown).toBe(true);
  });
});

describe("an exit pays a scheduled fee rise that lands before it does (B:L-14)", () => {
  const T = 1_790_000_000n;
  const v8Factory = getAddress("0x4C6ae21e12f2962DC74b03469b57F8f1D591C9cE");
  const rise = (inS: number) => ({ nextFeeBps: 20, nextFeeFrom: Number(T) + inS });

  it("plans with the higher fee when it takes effect before the plan's deadline", () => {
    expect(exitFeeBps(10, rise(60), T)).toBe(20);
    expect(exitFeeBps(10, rise(3_600), T)).toBe(10);
    expect(exitFeeBps(10, { nextFeeBps: 5, nextFeeFrom: Number(T) + 60 }, T)).toBe(10);
    expect(exitFeeBps(10, { nextFeeBps: 0, nextFeeFrom: 0 }, T)).toBe(10);
    expect(exitFeeBps(10, null, T)).toBe(10);
  });

  /** A holder's factory: today's fee 10 bps, and 20 bps from `from`. */
  const factory = (from: number) => {
    const reads: string[] = [];
    const client = {
      readContract: async ({ functionName }: { functionName: string }) => {
        reads.push(functionName);
        if (functionName === "feeBps") return 10;
        if (functionName === "marketConfig") return [true, 10, 20, from, true] as const;
        throw new Error(functionName);
      },
    };
    return { reads, client: client as never };
  };
  const fresh = { tradeFeeBps: 10, timestamp: T };

  it("reads the schedule on the holder's own factory for a close sent 60 s before the rise", async () => {
    // A v8 account once v9 is current: its own factory's fee and schedule.
    const view = { ref: { role: "previous" as const, address: owner, version: 8 as const, factory: v8Factory }, key: "NVDA:previous", market: nvda };
    const { client, reads } = factory(Number(T) + 60);
    expect(await freshFeeBps(client, view, fresh, { exit: true })).toBe(20);
    expect(reads).toContain("marketConfig");
    // Adds keep today's fee (they sign it as their cap).
    expect(await freshFeeBps(client, view, fresh)).toBe(10);
  });

  it("does the same for the current account, and skips factories with no delay (before v8)", async () => {
    const cur = { ref: ref("current"), key: "NVDA", market: nvda };
    expect(await freshFeeBps(factory(Number(T) + 60).client, cur, fresh, { exit: true })).toBe(20);
    // v7.1, the last before v8.
    const old = { ref: ref("older", 7.1), key: "NVDA:v7.1", market: nvda };
    const { client, reads } = factory(Number(T) + 60);
    expect(await freshFeeBps(client, old, fresh, { exit: true })).toBe(10);
    expect(reads).not.toContain("marketConfig");
  });
});

describe("one market that can't be read or priced doesn't hide the others (2026-10-29 final F-01)", () => {
  it("reads each market on its own: no price is that market's state, a failed read is that market's error", async () => {
    const { readMarkets } = await import("./skate");
    const reads = await readMarkets(fakeChain({ oracleReverts: ["NVDA"], rpcFails: ["MSTR"] }).client, d);
    expect(reads.unpriced.NVDA).toMatchObject({ priceUnavailable: true, oraclePrice: null, priceError: "oracleReverted" });
    expect(reads.priced.NVDA).toBeUndefined();
    // Every market on NVDA's oracle (the curators' NVDA markets share it) has no price; the rest are priced.
    const onOracle = d.markets.filter((m) => m.params.oracle === nvda.params.oracle).map((m) => marketKey(m));
    expect(Object.keys(reads.unpriced).sort()).toEqual([...onOracle].sort());
    expect(reads.failed).toEqual(["MSTR"]);
    expect(reads.priced.cbBTC!.oraclePrice).toBeGreaterThan(0n);
    expect(Object.keys(reads.priced)).toHaveLength(d.markets.length - 1 - onOracle.length);
  });

  it("keeps a market's last snapshot while a read of it fails, and says it failed", async () => {
    const { readMarkets } = await import("./skate");
    const first = await readMarkets(fakeChain().client, d);
    const next = await readMarkets(fakeChain({ rpcFails: ["MSTR"] }).client, d, first);
    expect(next.priced.MSTR).toBe(first.priced.MSTR);
    expect(next.failed).toEqual(["MSTR"]);
  });

  it("fails as a whole only when no market could be read (the network itself)", async () => {
    const { readMarkets } = await import("./skate");
    await expect(readMarkets(fakeChain({ rpcFails: d.markets.map((m) => m.symbol) }).client, d)).rejects.toThrow("503");
  });

  it("splits a wallet's holdings: a market with no price keeps its positions apart, with the rest as before", async () => {
    const { readMarkets, splitHoldings } = await import("./skate");
    const reads = await readMarkets(fakeChain({ oracleReverts: ["NVDA"] }).client, d);
    const unpricedNvda = reads.unpriced.NVDA!;
    const hs: MarketHoldings[] = [
      { ...market(nvda, holding(ref("current"), 10n * E18, 900_000_000n, 10), [holding(ref("wallet"), E18, 0n, 0)]), snap: unpricedNvda },
      market(mstr, holding(ref("current"), 10n * E18, 100_000_000n, 10)),
    ];
    const { views, unpriced } = splitHoldings(hs);
    expect(views.map((m) => m.market.symbol)).toEqual(["MSTR"]);
    expect(unpriced.map((v) => v.key)).toEqual(["NVDA", "NVDA:wallet"]);
    expect(unpriced[0]!.snap).toBe(unpricedNvda);
    // The liquidation watcher keeps watching the markets it can price.
    expect(watchViews(views).map((v) => v.key)).toEqual(["MSTR"]);
  });
});

describe("a stock's staleness allowance is its own chain's (D-06)", () => {
  it("adds Base's 6 hours past the last close, not Robinhood Chain's 26", async () => {
    const { increaseOptions } = await import("./skate");
    const { lastUsEquityClose } = await import("./hours");
    const { snapAt } = await import("../components/trade/world.testkit");
    // Saturday 2026-10-31 12:00 UTC: the session closed Friday 20:00 ET.
    const sat = Date.UTC(2026, 9, 31, 12);
    const since = Math.ceil((sat - lastUsEquityClose(sat)!) / 1000);
    expect(increaseOptions(snapAt(10, { openCheck: null, feedStaleAfterS: 6 * 3600 }), [], sat).maxStalenessSeconds).toBe(since + 6 * 3600);
    // A snapshot without it (made by hand) keeps Robinhood Chain's.
    expect(increaseOptions(snapAt(10, { openCheck: null }), [], sat).maxStalenessSeconds).toBe(since + 26 * 3600);
  });
});

describe("an unguarded stock's allowance counts from a holiday that shut it (D-18)", () => {
  it("dates the last close from the factory's closure on a weekday holiday", async () => {
    const { increaseOptions } = await import("./skate");
    const { snapAt } = await import("../components/trade/world.testkit");
    // Thursday 2026-11-26 12:00 UTC, inside a closure from 05:00 UTC (midnight in New York) to Friday 05:00 UTC.
    const thu = Date.UTC(2026, 10, 26, 12);
    const holiday = { from: Date.UTC(2026, 10, 26, 5) / 1000, until: Date.UTC(2026, 10, 27, 5) / 1000 };
    const snap = snapAt(10, { openCheck: null, feedStaleAfterS: 6 * 3600 });
    expect(increaseOptions(snap, [holiday], thu).maxStalenessSeconds).toBe(7 * 3600 + 6 * 3600);
    // Without the closure it's a weekday in session: no allowance past the feed's.
    expect(increaseOptions(snap, [], thu).maxStalenessSeconds).toBeUndefined();
  });
});

describe("an unread safety input says so, never 'none' (2026-10-29 final F-10)", () => {
  const T = 1_790_000_000n;
  const v8Factory = getAddress("0x4C6ae21e12f2962DC74b03469b57F8f1D591C9cE");
  const fresh = { tradeFeeBps: 10, timestamp: T };
  /** feeBps answers; the fee schedule (marketConfig) can't be read. */
  const noSchedule = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "feeBps") return 10;
      throw new Error("HTTP request failed. Status: 503");
    },
  } as never;

  // An exit is never refused over the schedule (the lead's decision on F-10): it plans on today's fee, and the manage
  // panel's notice says the schedule couldn't be checked.
  it("plans an exit on today's fee when the fee schedule couldn't be read", async () => {
    const old = { ref: { role: "previous" as const, address: owner, version: 8 as const, factory: v8Factory }, key: "NVDA:previous", market: nvda };
    expect(await freshFeeBps(noSchedule, old, fresh, { exit: true })).toBe(10);
    // An add doesn't need it: today's fee is its cap.
    expect(await freshFeeBps(noSchedule, old, fresh)).toBe(10);
  });

  it("takes the current account's schedule from the fresh snapshot, unread included", async () => {
    const cur = { ref: ref("current"), key: "NVDA", market: nvda };
    expect(await freshFeeBps(noSchedule, cur, { ...fresh, nextFeeBps: null, nextFeeFrom: null }, { exit: true })).toBe(10);
    expect(await freshFeeBps(noSchedule, cur, { ...fresh, nextFeeBps: 20, nextFeeFrom: Number(T) + 60 }, { exit: true })).toBe(20);
    expect(await freshFeeBps(noSchedule, cur, { ...fresh, nextFeeBps: 0, nextFeeFrom: 0 }, { exit: true })).toBe(10);
  });

  it("says when a Morpho permission couldn't be read, instead of counting it off", async () => {
    const { readPermissions } = await import("./skate");
    const client = {
      readContract: async ({ functionName, args }: { functionName: string; args?: readonly Address[] }) => {
        if (functionName === "successor") return "0x0000000000000000000000000000000000000000";
        if (args?.[1] === d.generalAdapter1) throw new Error("HTTP request failed. Status: 503");
        return false;
      },
    } as never;
    expect(await readPermissions(client, d, owner)).toMatchObject({ walletTo: [], adapter: false, unknown: true });
  });
});

describe("fills and opens say when what holds them couldn't be checked (2026-10-29 final F-10)", () => {
  const base = { session: true, sessionClosed: null, sessionUnknown: false, sequencer: null, sequencerUnknown: false };

  it("says so on a failed sequencer read, and on a session market's failed session read", async () => {
    const { gateWords, CHAIN_UNKNOWN, FILLS_UNKNOWN } = await import("./skate");
    expect(gateWords({ ...base, sequencerUnknown: true })).toEqual({ fills: FILLS_UNKNOWN, opens: CHAIN_UNKNOWN });
    expect(gateWords({ ...base, sessionUnknown: true })).toEqual({ fills: FILLS_UNKNOWN, opens: null });
    // A market without a session doesn't wait on it.
    expect(gateWords({ ...base, session: false, sessionUnknown: true })).toEqual({ fills: null, opens: null });
  });

  it("keeps what it knows first, and says nothing when nothing holds them", async () => {
    const { gateWords } = await import("./skate");
    expect(gateWords({ ...base, sessionClosed: true, sequencerUnknown: true }).fills).toBe("Fills resume when the market opens.");
    // With the factory's calendar read, when they resume (2026-10-29 final N-13).
    expect(gateWords({ ...base, sessionClosed: true, resumesIn: "1h 0m" }).fills).toBe("Fills resume in 1h 0m.");
    expect(gateWords({ ...base, sequencer: { fill: false, down: true } }).opens).toBe("Chain is behind. Prices may lag.");
    expect(gateWords({ ...base, sessionClosed: false, sequencer: { fill: true, down: false } })).toEqual({ fills: null, opens: null });
  });
});

describe("snapshots are kept by market key, so markets that share a collateral don't overwrite each other (v12)", () => {
  it("reads NVDA, NVDA Galaxy and NVDA Thesis as three markets", async () => {
    const { readMarkets, marketReadNotice } = await import("./skate");
    const { dV12, galaxy } = await import("./curated.testkit");
    const r = await readMarkets(fakeChain().client, dV12);
    expect(Object.keys(r.priced)).toEqual(expect.arrayContaining(["NVDA", "NVDA-galaxy", "NVDA-thesis"]));
    expect(r.priced["NVDA-galaxy"]!.market).toBe(galaxy);
    expect(r.priced.NVDA!.market.key ?? r.priced.NVDA!.market.symbol).toBe("NVDA");
    // A failed read names the market by its label.
    expect(marketReadNotice(galaxy, { ...r, failed: ["NVDA-galaxy"] })).toEqual({ lead: "Couldn't read NVDA Galaxy. Retrying." });
    expect(marketReadNotice(galaxy, r)).toBeNull();
  });
});

describe("Robinhood testnet's NVDA market is Galaxy's: the 77% market and Thesis's take no new positions", () => {
  it("leaves the closed markets out of what Trade lists, so an old ?m=NVDA link opens Galaxy's", async () => {
    const { openMarkets, pickMarket } = await import("./skate");
    const { dV12, galaxy } = await import("./curated.testkit");
    const open = openMarkets(dV12);
    expect(open.filter((m) => m.symbol === "NVDA")).toEqual([galaxy]);
    expect(pickMarket(open, "NVDA")).toBe(galaxy);
    // Another chain's deployment keeps a market keyed NVDA.
    expect(openMarkets({ ...dV12, chainId: 31337 }).length).toBe(dV12.markets.length);
  });
});
