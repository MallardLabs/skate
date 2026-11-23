/**
 * v12 moves between markets: who can move, where to, and what the Move tab and the nudges say. Markets that share a
 * collateral are told apart by key everywhere a market is picked, read or remembered.
 */
import { getMarket, isPriced, marketKey, usdToOraclePrice, type MarketSnapshot, type MovePlan, type UnpricedMarketSnapshot } from "@skate/sdk";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { accountV11, accountV12, dV12, galaxy, owner, thesis } from "./curated.testkit";
import { HELD, snapAt } from "../components/trade/world.testkit";
import {
  blockedText,
  dismissNudge,
  existingFrom,
  fitLine,
  flashShort,
  moveAccount,
  moveFeeText,
  moveNudge,
  moveSourceOf,
  moveTargetRows,
  nudgeDismissed,
  nudgeKey,
  nudgeText,
  targetSub,
} from "./moveMarket";
import { pickMarket, toViews } from "./skate";

const nvda = getMarket(dV12, "NVDA");
const E6 = 10n ** 6n;
const at = (market: typeof galaxy, over: Partial<MarketSnapshot> = {}): MarketSnapshot =>
  snapAt(10, { market, oraclePrice: usdToOraclePrice(market, 180), ...over });
const reads = (over: Record<string, MarketSnapshot | UnpricedMarketSnapshot | null> = {}) => {
  const all: Record<string, MarketSnapshot | UnpricedMarketSnapshot | null> = { NVDA: at(nvda), "NVDA-galaxy": at(galaxy), "NVDA-thesis": at(thesis), ...over };
  const priced: Record<string, MarketSnapshot> = {};
  const unpriced: Record<string, UnpricedMarketSnapshot> = {};
  for (const [k, s] of Object.entries(all)) {
    if (!s) continue;
    if (isPriced(s)) priced[k] = s;
    else unpriced[k] = s;
  }
  return { priced, unpriced, failed: [] as string[] };
};

describe("markets that share a collateral are picked by key", () => {
  it("finds a market by key, an old link's symbol by its own market, else the first", () => {
    const ms = dV12.markets;
    expect(pickMarket(ms, "nvda-galaxy")).toBe(galaxy);
    expect(pickMarket(ms, "NVDA")).toBe(nvda);
    expect(pickMarket(ms, "nope")).toBe(ms[0]);
    expect(pickMarket(ms, undefined)).toBe(ms[0]);
  });

  it("keys each holder's view by the market key, so two NVDA markets get two rows", () => {
    const holding = (market: typeof galaxy) => ({
      market,
      snap: at(market),
      current: { position: HELD, holder: accountV12, ref: { role: "current" as const, address: accountV12.address, version: 12, factory: dV12.accounts!.factory }, tradeFeeBps: 10 },
      others: [{ position: HELD, holder: { kind: "wallet" as const, address: owner }, ref: { role: "wallet" as const, address: owner, version: null, factory: null }, tradeFeeBps: 0 }],
      unreadable: [],
    });
    const views = toViews([holding(nvda), holding(galaxy)]);
    expect(views.map((v) => v.current.key)).toEqual(["NVDA", "NVDA-galaxy"]);
    expect(views.map((v) => v.others[0]!.key)).toEqual(["NVDA:wallet", "NVDA-galaxy:wallet"]);
  });
});

describe("who can move a position to another market (v12)", () => {
  it("only a current account from v12", () => {
    expect(moveAccount(dV12, accountV12)).toBe(accountV12);
    expect(moveAccount(dV12, accountV11)).toBeNull();
    expect(moveAccount(dV12, { kind: "wallet", address: owner })).toBeNull();
    // A v11 deployment: its accounts get the upgrade path instead.
    expect(moveAccount({ ...dV12, accounts: { ...dV12.accounts!, version: 11 } }, { ...accountV12, version: 11 })).toBeNull();
  });

  it("moves the account's own position, the wallet's, and the old account's", () => {
    expect(moveSourceOf({ role: "current", holder: accountV12 }, accountV12)).toBe("account");
    expect(moveSourceOf({ role: "wallet", holder: { kind: "wallet", address: owner } }, accountV12)).toBe("wallet");
    expect(moveSourceOf({ role: "previous", holder: accountV11 }, accountV12)).toBe("previous");
    expect(moveSourceOf({ role: "previous", holder: { ...accountV11, deployed: false } }, accountV12)).toBeNull();
    expect(moveSourceOf({ role: "older", holder: { ...accountV11, version: 10 } }, accountV12)).toBeNull();
    expect(moveSourceOf({ role: "current", holder: accountV12 }, null)).toBeNull();
  });
});

describe("where it can move", () => {
  const rows = (r = reads(), position = HELD) => moveTargetRows({ d: dV12, from: nvda, position, source: "account", reads: r });

  it("lists the other markets on the same collateral, with LLTV and max leverage", () => {
    const r = rows();
    expect(r.map((x) => x.label)).toEqual(["NVDA Galaxy", "NVDA Thesis"]);
    expect(targetSub(r[0]!)).toMatch(/^62\.5% LLTV, \d\.\d× max$/);
    expect(targetSub(r[1]!)).toMatch(/^38\.5% LLTV, \d\.\d× max$/);
    expect(r.every((x) => x.disabled === null)).toBe(true);
    // Thesis needs some paid down from 50% to its 33.5% default; Galaxy takes it as it is.
    expect(r[0]!.payDown).toBe(0n);
    expect(r[1]!.payDown! > 0n).toBe(true);
  });

  it("hides a market that isn't listed", () => {
    expect(rows(reads({ "NVDA-galaxy": at(galaxy, { openCheck: "unlisted" }) })).map((x) => x.key)).toEqual(["NVDA-thesis"]);
  });

  it("disables one that can't lend what the move borrows there, even paid down", () => {
    const r = rows(reads({ "NVDA-thesis": at(thesis, { liquidity: 100n * E6 }) }));
    expect(r.find((x) => x.key === "NVDA-thesis")!.disabled).toBe("Not enough USDG to borrow there");
    // No debt: nothing to borrow.
    expect(rows(reads({ "NVDA-thesis": at(thesis, { liquidity: 0n }) }), { ...HELD, debt: 0n, borrowShares: 0n })[1]!.disabled).toBeNull();
  });

  it("disables one it couldn't read, or with no price, saying so", () => {
    const { oraclePrice: _o, priceUsd: _p, ...rest } = at(thesis);
    const r = rows(reads({ "NVDA-galaxy": null, "NVDA-thesis": rest as unknown as UnpricedMarketSnapshot }));
    expect(r.map((x) => x.disabled)).toEqual(["Couldn't read it", "No price right now"]);
  });
});

describe("the Move tab's words", () => {
  const plan = (over: Partial<MovePlan>): MovePlan =>
    ({ fit: "none", args: { pullLoan: 0n, pullCollateral: 0n, sell: 0n }, fees: { walletFee: 0n, saleFee: 0n, saleFeeCollateral: 0n, total: 0n }, ...over }) as MovePlan;

  it("says what each fit takes", () => {
    expect(fitLine(plan({ fit: "walletLoan", args: { ...plan({}).args, pullLoan: 2_970n * E6 } }), thesis)).toBe("Pays 2,970 USDG of debt from your wallet.");
    expect(fitLine(plan({ fit: "walletCollateral", args: { ...plan({}).args, pullCollateral: 62n * 10n ** 17n } }), thesis)).toBe("Adds 6.2 NVDA from your wallet.");
    expect(fitLine(plan({ fit: "sell", args: { ...plan({}).args, sell: 69n * 10n ** 17n } }), thesis)).toBe("Sells 6.9 NVDA in the move.");
    expect(fitLine(plan({}), thesis)).toBeNull();
  });

  it("calls a move with no fee free, and prices one that pays", () => {
    expect(moveFeeText(plan({}), thesis)).toBe("Free");
    const wallet = plan({ fees: { walletFee: 10n ** 17n, saleFee: 0n, saleFeeCollateral: 0n, total: 18n * E6 } });
    expect(moveFeeText(wallet, thesis)).toBe("$18.00 (0.1 NVDA)");
    const both = plan({ fees: { walletFee: 10n ** 17n, saleFee: 2n * E6, saleFeeCollateral: 0n, total: 20n * E6 } });
    expect(moveFeeText(both, thesis)).toBe("$20.00 (0.1 NVDA and 2.00 USDG)");
  });

  it("says why a move can't go, in a few words", () => {
    expect(blockedText("liquidity", thesis)).toBe("Not enough USDG to borrow there");
    expect(blockedText("wallet", thesis)).toBe("Not enough in wallet");
    expect(blockedText("unlisted", thesis)).toBe("Market not open to moves");
  });

  it("waits while Morpho holds less idle than the flash loan needs", () => {
    expect(flashShort(HELD, 8_999n * E6)).toBe(true);
    expect(flashShort(HELD, 9_000n * E6)).toBe(false);
    expect(flashShort(HELD, undefined)).toBe(false);
  });
});

describe("nudges", () => {
  const view = (snap: MarketSnapshot, position = HELD) => ({ snap, position, role: "current" as const, holder: accountV12, market: snap.market });

  it("a delisted market says where to go", () => {
    const from = at(nvda, { openCheck: "unlisted", borrowApy: 0.05 });
    const n = moveNudge({ view: view(from), account: accountV12, d: dV12, reads: reads(), dismissed: true });
    expect(n?.reason).toBe("delisted");
    // Galaxy fits as it is; Thesis needs a pay-down: Galaxy first. Dismissing doesn't hide a closing market.
    expect(marketKey(n!.to.market)).toBe("NVDA-galaxy");
    expect(nudgeText(n!, nvda)).toBe("Market closing. Move to NVDA Galaxy.");
  });

  it("a market that borrows meaningfully cheaper, until dismissed", () => {
    const from = at(nvda, { borrowApy: 0.08 });
    const r = reads({ "NVDA-galaxy": at(galaxy, { borrowApy: 0.059 }) });
    const n = moveNudge({ view: view(from), account: accountV12, d: dV12, reads: r, dismissed: false });
    expect(n?.reason).toBe("cheaper");
    expect(nudgeText(n!, nvda)).toBe("Save 2.1% on NVDA. Move?");
    expect(moveNudge({ view: view(from), account: accountV12, d: dV12, reads: r, dismissed: true })).toBeNull();
  });

  it("says nothing without a v12 account, or when nothing is cheaper", () => {
    const from = at(nvda, { borrowApy: 0.08 });
    const r = reads({ "NVDA-galaxy": at(galaxy, { borrowApy: 0.059 }) });
    expect(moveNudge({ view: view(from), account: null, d: dV12, reads: r, dismissed: false })).toBeNull();
    expect(moveNudge({ view: view(at(nvda)), account: accountV12, d: dV12, reads: reads(), dismissed: false })).toBeNull();
  });

  describe("a dismissal is remembered in this browser", () => {
    const stored = new Map<string, string>();
    const g = globalThis as { localStorage?: unknown };
    const before = g.localStorage;
    afterEach(() => stored.clear());
    afterAll(() => void (g.localStorage = before));

    it("per holder and market", () => {
      g.localStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) };
      const k = nudgeKey(46630, owner, nvda.id);
      expect(nudgeDismissed(k)).toBe(false);
      dismissNudge(k);
      expect(nudgeDismissed(k)).toBe(true);
      expect(nudgeDismissed(nudgeKey(46630, owner, galaxy.id))).toBe(false);
    });

    it("and storage that throws never breaks the page", () => {
      g.localStorage = {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
      };
      const k = nudgeKey(46630, owner, nvda.id);
      expect(() => dismissNudge(k)).not.toThrow();
      expect(nudgeDismissed(k)).toBe(false);
    });
  });
});

describe("a move onto a market where the account already holds a position joins it", () => {
  const holding = (market: typeof galaxy, position = HELD) => ({
    market,
    snap: at(market),
    current: { position, holder: accountV12, ref: { role: "current" as const, address: accountV12.address, version: 12, factory: dV12.accounts!.factory }, tradeFeeBps: 10 },
    others: [],
    unreadable: [],
  });

  it("finds the account's own positions by market, and nothing where it holds none", () => {
    const empty = { collateral: 0n, debt: 0n, borrowShares: 0n };
    const on = existingFrom(toViews([holding(thesis), holding(galaxy, empty)]), accountV12);
    expect(on(thesis.id)).toBe(HELD);
    expect(on(galaxy.id)).toBeUndefined();
    expect(existingFrom(toViews([holding(thesis)]), null)(thesis.id)).toBeUndefined();
  });

  it("sizes the pay-down on the merged position", () => {
    const alone = moveTargetRows({ d: dV12, from: nvda, position: HELD, source: "account", reads: reads() });
    const joined = moveTargetRows({ d: dV12, from: nvda, position: HELD, source: "account", reads: reads(), existing: (id) => (id === thesis.id ? HELD : undefined) });
    const t = (r: typeof alone) => r.find((x) => x.key === "NVDA-thesis")!;
    expect(t(joined).existing).toBe(HELD);
    expect(t(joined).payDown! > t(alone).payDown!).toBe(true);
    expect(joined.find((x) => x.key === "NVDA-galaxy")!.existing).toBeNull();
  });
});
