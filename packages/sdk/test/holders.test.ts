/**
 * Every holder of a wallet's positions (A:F-04, B:L-17, A:H671, B:I-3, A:F-05): the current account, the previous and
 * older accounts, and the wallet. Each non-empty one is reported beside the current account's view, never collapsed
 * by precedence, and each carries the fee its own factory charges.
 */
import { decodeFunctionData, getAddress, maxUint256, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { accountFactoryAbi } from "../src/abis";
import {
  accountMigrateTx,
  accountOpenTx,
  accountReduceTx,
  accountRepayTx,
  accountSupplyCollateralTx,
  accountWithdrawTx,
  predictAccount,
  type AccountHolder,
} from "../src/account";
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
    // The roles follow the deployment file in order, newest first (versions.test.ts pins the file's versions and
    // the addresses cast reads from each factory).
    expect(h.map((x) => [x.role, x.version])).toEqual([
      ["current", d.accounts!.version],
      ["previous", d.previousAccounts!.version],
      ...d.olderAccounts.map((a) => ["older", a.version]),
      ["wallet", null],
    ]);
    const versions = h.slice(0, -1).map((x) => x.version!);
    expect(versions).toEqual([...versions].sort((a, b) => b - a));
    expect(h[0]!.address).toBe(current);
    expect(h[1]!.address).toBe(previous);
    expect(h.slice(2, -1).map((x) => x.address)).toEqual(d.olderAccounts.map((a) => predictAccount(a, owner)));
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
    expect(n!.current.holder).toMatchObject({ kind: "account", address: current, deployed: true, version: d.accounts!.version });
    expect(n!.others.map((o) => [o.ref.role, o.position.collateral])).toEqual([["wallet", 12n * 10n ** 18n]]);
    expect(n!.others[0]!.holder).toEqual({ kind: "wallet", address: owner });
    expect(n!.others[0]!.tradeFeeBps).toBe(0);

    expect(m!.current.position.collateral).toBe(0n);
    const old = m!.others[0]!;
    expect(old.ref.role).toBe("previous");
    expect(old.holder).toMatchObject({ kind: "account", address: previous, deployed: true, previous: true, version: d.previousAccounts!.version });
    // The previous factory's own fee, not a hard-coded 0.
    expect(old.tradeFeeBps).toBe(7);
    expect(old.position.debt).toBeGreaterThan(0n);
  });

  // The positions refresh every few seconds: an account found deployed stays deployed, so it isn't asked again; one
  // not deployed yet is, until its first trade deploys it.
  it("checks an account's code until it's found deployed", async () => {
    let live = false;
    const { client, calls } = stubClient({
      getCode: ({ address }: { address: Address }) => (address === current && live ? "0x60" : "0x"),
      feeBps: feeByFactory,
      position: positions({}),
    });
    const codeChecks = () => calls.filter((c) => c.functionName === "getCode").length;
    const [first] = await readHoldings(client, d, owner, snaps.slice(0, 1));
    expect(first!.current.holder).toMatchObject({ deployed: false });
    live = true;
    const [second] = await readHoldings(client, d, owner, snaps.slice(0, 1));
    expect(second!.current.holder).toMatchObject({ deployed: true });
    const before = codeChecks();
    const [third] = await readHoldings(client, d, owner, snaps.slice(0, 1));
    expect(third!.current.holder).toMatchObject({ deployed: true });
    expect(codeChecks()).toBe(before);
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

describe("a holder that isn't deployed", () => {
  // Anyone can supply collateral to a predicted address, so an older account that was never deployed can show a
  // position. The factory's createAndCall only ever deploys the current account and runs the call there.
  const close = {
    repayShares: 1n,
    collateralToSell: maxUint256,
    minLoanOut: 1n,
    minPriceX36: 1n,
    deadline: 1_790_000_600n,
    withdrawRest: false,
    routeIn: 10n ** 16n,
  };
  const repayClose = { pull: 1n, repayShares: maxUint256, withdrawCollateral: maxUint256 };

  it("is never acted on through the current account", async () => {
    const { client } = stubClient({
      getCode: () => "0x",
      feeBps: feeByFactory,
      position: positions({ [nvda.id]: { [previous]: [0n, 0n, 10n ** 16n], [v6]: [0n, 0n, 10n ** 16n] } }),
    });
    const [n] = await readHoldings(client, d, owner, snaps);
    const planted = n!.others.map((o) => o.holder as AccountHolder);
    expect(planted.map((h) => [h.address, h.deployed])).toEqual([
      [previous, false],
      [v6, false],
    ]);
    for (const account of planted) {
      const ctx = { deployment: d, market: nvda, account };
      expect(() => accountReduceTx(ctx, close, 100)).toThrow(/isn't deployed/);
      expect(() => accountRepayTx(ctx, repayClose)).toThrow(/isn't deployed/);
      expect(() => accountWithdrawTx(ctx, maxUint256)).toThrow(/isn't deployed/);
      // v6 has no open here at all.
      expect(() => accountSupplyCollateralTx(ctx, 1n)).toThrow(/isn't deployed|Can't open on a version 6/);
      expect(() => accountMigrateTx(ctx, owner)).toThrow(/isn't deployed/);
    }
  });

  it("deploys the current account on its first trade", () => {
    const account: AccountHolder = { kind: "account", address: current, deployed: false, version: d.accounts!.version };
    const ctx = { deployment: d, market: nvda, account };
    for (const tx of [accountRepayTx(ctx, repayClose), accountSupplyCollateralTx(ctx, 1n), accountMigrateTx(ctx, owner)]) {
      expect(tx.to).toBe(d.accounts!.factory);
      expect(decodeFunctionData({ abi: accountFactoryAbi, data: tx.data }).functionName).toBe("createAndCall");
    }
    // A holder with no version of its own is the current one unless it's marked previous.
    const unversioned: AccountHolder = { kind: "account", address: current, deployed: false };
    expect(accountRepayTx({ ...ctx, account: unversioned }, repayClose).to).toBe(d.accounts!.factory);
    const add = { ...close, equityCollateral: 1n, equityLoan: 0n, borrowAssets: 0n, minCollateralOut: 0n };
    expect(() => accountOpenTx({ ...ctx, account: { ...unversioned, previous: true } }, add, 0)).toThrow(/isn't deployed/);
  });
});
