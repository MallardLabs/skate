/**
 * Every holder of a wallet's positions (A:F-04, B:L-17, A:H671, B:I-3, A:F-05): the current account, the previous and
 * older accounts, and the wallet. Each non-empty one is reported beside the current account's view, never collapsed
 * by precedence, and each carries the fee its own factory charges.
 */
import { getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { predictAccount } from "../src/account";
import { getDeployment, getMarket } from "../src/deployments";
import { holdersOf, readHoldings } from "../src/holders";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";
import { stubClient } from "./stubClient";

const d = getDeployment(46630);
const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
const nvda = getMarket(d, "NVDA");
const mstr = getMarket(d, "MSTR");
const current = predictAccount(d.accounts!, owner);
const previous = predictAccount(d.previousAccounts!, owner);
const v6 = predictAccount(d.olderAccounts.find((a) => a.version === 6)!, owner);

const snapOf = (market: typeof nvda) =>
  ({
    market,
    oraclePrice: usdToOraclePrice(market, 180),
    tradeFeeBps: 10,
    state: { totalSupplyAssets: 10n ** 14n, totalSupplyShares: 10n ** 20n, totalBorrowAssets: 10n ** 13n, totalBorrowShares: 10n ** 19n, lastUpdate: 0n, fee: 0n },
  }) as unknown as MarketSnapshot;
const snaps = [snapOf(nvda), snapOf(mstr)];

/** Morpho positions by (market id, holder): [supplyShares, borrowShares, collateral]. */
function positions(map: Record<string, Record<string, readonly [bigint, bigint, bigint]>>) {
  return ({ args }: { args?: readonly unknown[] }) => {
    const [id, user] = args as [string, Address];
    const p = map[id]?.[getAddress(user)];
    if (p === undefined) return [0n, 0n, 0n];
    if (p[0] < 0n) throw new Error("rpc down");
    return p;
  };
}
const feeByFactory = ({ address }: { address: Address }) => {
  if (address === d.accounts!.factory) return 10;
  if (address === d.previousAccounts!.factory) return 7;
  return 1000;
};

describe("holdersOf", () => {
  it("lists the current, previous and older accounts with their versions, then the wallet", () => {
    const h = holdersOf(d, owner);
    expect(h.map((x) => [x.role, x.version])).toEqual([
      ["current", 8],
      ["previous", 7.1],
      ["older", 7],
      ["older", 6],
      ["older", 5],
      ["older", 4],
      ["older", 3],
      ["wallet", null],
    ]);
    expect(h[0]!.address).toBe(getAddress("0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2"));
    expect(h[1]!.address).toBe(getAddress("0xb36a94fB7bCfBf1ccD10C96C5E2e44BFfEcA59E3"));
    expect(h.at(-1)).toEqual({ role: "wallet", address: owner, version: null, factory: null });
  });

  it("is just the wallet on a deployment without accounts", () => {
    expect(holdersOf({ ...d, accounts: null, previousAccounts: null, olderAccounts: [] }, owner)).toEqual([
      { role: "wallet", address: owner, version: null, factory: null },
    ]);
  });
});

describe("readHoldings", () => {
  it("keeps a wallet position beside dust in the current account, and a previous-account one beside an empty current", async () => {
    const { client } = stubClient({
      getCode: ({ address }: { address: Address }) => (address === current || address === previous ? "0x60" : "0x"),
      feeBps: feeByFactory,
      position: positions({
        [nvda.id]: { [current]: [0n, 0n, 1n], [owner]: [0n, 0n, 12n * 10n ** 18n] },
        [mstr.id]: { [previous]: [0n, 10n ** 15n, 20n * 10n ** 18n] },
      }),
    });
    const [n, m] = await readHoldings(client, d, owner, snaps);

    expect(n!.current.ref.role).toBe("current");
    expect(n!.current.position.collateral).toBe(1n);
    expect(n!.current.holder).toMatchObject({ kind: "account", address: current, deployed: true, version: 8 });
    expect(n!.others.map((o) => [o.ref.role, o.position.collateral])).toEqual([["wallet", 12n * 10n ** 18n]]);
    expect(n!.others[0]!.holder).toEqual({ kind: "wallet", address: owner });
    expect(n!.others[0]!.tradeFeeBps).toBe(0);

    expect(m!.current.position.collateral).toBe(0n);
    const old = m!.others[0]!;
    expect(old.ref.role).toBe("previous");
    expect(old.holder).toMatchObject({ kind: "account", address: previous, deployed: true, previous: true, version: 7.1 });
    // The previous factory's own fee, not a hard-coded 0.
    expect(old.tradeFeeBps).toBe(7);
    expect(old.position.debt).toBeGreaterThan(0n);
  });

  it("shows positions stranded on an older version, with no trade fee to quote", async () => {
    const { client } = stubClient({
      getCode: () => "0x60",
      feeBps: feeByFactory,
      position: positions({ [nvda.id]: { [v6]: [0n, 10n ** 15n, 5n * 10n ** 18n] } }),
    });
    const [n] = await readHoldings(client, d, owner, snaps);
    expect(n!.others.map((o) => [o.ref.role, o.ref.version, o.tradeFeeBps])).toEqual([["older", 6, null]]);
  });

  it("marks a holder it couldn't read instead of dropping it", async () => {
    const { client } = stubClient({
      getCode: () => "0x60",
      feeBps: feeByFactory,
      position: positions({ [nvda.id]: { [previous]: [-1n, 0n, 0n] } }),
    });
    const [n, m] = await readHoldings(client, d, owner, snaps);
    expect(n!.unreadable.map((r) => r.role)).toEqual(["previous"]);
    expect(m!.unreadable).toEqual([]);
  });
});
