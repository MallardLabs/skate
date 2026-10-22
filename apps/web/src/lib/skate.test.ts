/**
 * A wallet's positions, one row per holder (A:F-04, B:L-17, B:L-18, A:H671, A:H672, A:H675, A:H676, A:H674, B:I-3):
 * the current account's view is always there (new money goes there), and every other non-empty holder (the previous
 * account, older accounts, the wallet) gets its own row with its own fee, never hidden behind dust in another holder.
 */
import {
  deployments,
  getMarket,
  holdersOf,
  predictAccount,
  usdToOraclePrice,
  type Holding,
  type HolderRef,
  type MarketHoldings,
  type MarketSnapshot,
  type SkateMarket,
} from "@skate/sdk";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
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

const market = (m: SkateMarket, current: Holding, others: Holding[] = [], unreadable: HolderRef[] = [], price?: number): MarketHoldings => ({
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
    expect(openViews(views)[0]!.holder).toMatchObject({ kind: "account", previous: true, version: 7.1 });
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
      { tradeFeeBps: 10, accountVersion: 8 },
      { tradeFeeBps: 25, accountVersion: 7.1 },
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

  it("offers turning off a wallet permission the account kept", async () => {
    const { permissionOffers } = await import("./skate");
    const views = toViews([market(nvda, holding(ref("current"), E18, 0n, 10))]);
    expect(permissionOffers({ ...none, walletTo: [current] }, views, d)).toEqual([{ kind: "account", account: current }]);
  });

  it("offers turning off Morpho's adapter once the wallet holds nothing", async () => {
    const { permissionOffers } = await import("./skate");
    const empty = toViews([market(nvda, holding(ref("current"), E18, 0n, 10))]);
    expect(permissionOffers({ ...none, adapter: true }, empty, d)).toEqual([{ kind: "adapter" }]);
    // Still a wallet position: its bundles need the adapter.
    const held = toViews([market(nvda, holding(ref("current"), E18, 0n, 10), [holding(ref("wallet"), E18, 0n, 0)])]);
    expect(permissionOffers({ ...none, adapter: true }, held, d)).toEqual([]);
  });

  it("offers taking a successor's permission back only after the old account's last market moved", async () => {
    const { permissionOffers } = await import("./skate");
    const grant = { from: previous, to: current };
    // NVDA moved, MSTR still in the old account: the next move needs the permission, so nothing's offered.
    const midway = toViews([
      market(nvda, holding(ref("current"), E18, 0n, 10)),
      market(mstr, holding(ref("current"), 0n, 0n, 10), [holding(ref("previous"), E18, 0n, 0)]),
    ]);
    expect(permissionOffers({ ...none, successors: [grant] }, midway, d)).toEqual([]);
    const done = toViews([market(nvda, holding(ref("current"), E18, 0n, 10)), market(mstr, holding(ref("current"), E18, 0n, 10))]);
    expect(permissionOffers({ ...none, successors: [grant] }, done, d)).toEqual([{ kind: "successor", from: previous, to: current }]);
  });

  it("offers nothing while a market's holders couldn't be read", async () => {
    const { permissionOffers } = await import("./skate");
    const views = toViews([market(nvda, holding(ref("current"), E18, 0n, 10), [], [ref("previous")])]);
    expect(permissionOffers({ walletTo: [], adapter: true, successors: [{ from: previous, to: current }] }, views, d)).toEqual([]);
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
          if (address === v4) throw new Error("no such function");
          return "0x0000000000000000000000000000000000000000";
        }
        const [from, to] = args!;
        return (from === owner && (to === current || to === d.generalAdapter1)) || (from === previous && to === current);
      },
    } as never;
    expect(await readPermissions(client, d, owner)).toEqual({ walletTo: [current], adapter: true, successors: [{ from: previous, to: current }] });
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
    const cur = { ref: { ...ref("current"), version: 8 as const, factory: v8Factory }, key: "NVDA", market: nvda };
    expect(await freshFeeBps(factory(Number(T) + 60).client, cur, fresh, { exit: true })).toBe(20);
    const old = { ref: ref("previous"), key: "NVDA:previous", market: nvda };
    const { client, reads } = factory(Number(T) + 60);
    expect(await freshFeeBps(client, old, fresh, { exit: true })).toBe(10);
    expect(reads).not.toContain("marketConfig");
  });
});
