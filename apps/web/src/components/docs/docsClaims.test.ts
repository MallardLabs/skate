import { deployments } from "@skate/sdk";
import { describe, expect, it } from "vitest";
import contractsReadme from "../../../../../contracts/README.md?raw";
import demoScript from "../../../../../docs/demo-script.md?raw";
import exitDoc from "../../../../../docs/exit-without-skate9.md?raw";
import fees from "../../../../../docs/fees.md?raw";
import feesRoutes from "../../../../../docs/fees-routes.md?raw";
import perpFunding from "../../../../../docs/perp-funding-apis.md?raw";
import privacy from "../../../../../docs/legal/privacy.md?raw";
import terms from "../../../../../docs/legal/terms.md?raw";
import chain from "../../../../../docs/robinhood-chain.md?raw";
import swapRouting from "../../../../../docs/swap-routing.md?raw";
import trust from "../../../../../docs/trust-assumptions.md?raw";
import readme from "../../../../../README.md?raw";
import docsRoute from "../../routes/docs.tsx?raw";
import advancedRoute from "../../routes/docs_.advanced.tsx?raw";
import advanced from "./AdvancedSections.tsx?raw";
import sections from "./DocsSections.tsx?raw";

// Sentences the 2026-10-21 audits found wrong, and the facts that replace them. The docs and the legal pages ship in
// the web bundle (terms.tsx and privacy.tsx import the .md files), so they're checked here.

/** Collapses whitespace, so a check doesn't depend on where a line wraps. */
const flat = (s: string) => s.replace(/\s+/g, " ");

/** The sentence of `doc` that contains `phrase`. */
const sentenceWith = (doc: string, phrase: string) => flat(doc).split(/(?<=[.!?])\s+/).find((s) => s.includes(phrase));

/** Names account version 9 (live accounts are v8, older ones still hold positions). */
const NAMES_V9 = /\bversion 9\b|\bv9\b/;

describe("legal terms", () => {
  const t = flat(terms);

  it("says skate9 deploys its own contracts (B:docs-claims #2)", () => {
    expect(t).not.toContain("doesn't deploy its own smart contracts");
    expect(t).toMatch(/skate9 deploys .{0,80}smart contracts of its own/);
  });

  it("names the account and the direct exit instead of other interfaces (B:docs-claims #3)", () => {
    expect(t).not.toContain("you may be able to manage them through other interfaces");
    expect(t).toMatch(/call your skate9 account directly/);
  });

  it("says the old account can take the successor permission back (A:H616)", () => {
    expect(t).not.toContain("can't take that permission back");
    expect(t).toMatch(/can take it back at any time/);
    expect(t).toMatch(/version 4 accounts can't/i);
    expect(t).toMatch(/version just before it/);
  });

  it("doesn't say older versions are free while versions 1 to 6 still charge (B:docs-claims #4)", () => {
    expect(t).not.toMatch(/older skate9 version, aren't charged/);
    expect(t).toMatch(/versions 1 to 6/);
    expect(t).toMatch(/share of the interest/);
    expect(t).toMatch(/retir/);
  });

  it("discloses chain censorship, USDG freezes and issuer burns and upgrades (B:I-7)", () => {
    expect(t).toMatch(/\*\*Censorship\.\*\*/);
    expect(t).toMatch(/forced in through Ethereum/);
    expect(t).toMatch(/\*\*USDG freezes\.\*\*/);
    expect(t).toMatch(/adminBurn/);
    expect(t).toMatch(/upgrade the token contracts/);
  });

  it("says trims are free, the owner's own included (B:L-24)", () => {
    expect(t).toMatch(/Trims and liquidations pay no skate9 fee, including a trim you run on your own position/);
  });

  it("says the account's owner is fixed and how to change wallets (B:L-45)", () => {
    expect(t).toMatch(/close the position and open it again from the new wallet/);
  });

  it("says a stuck price blocks a sale but not repaying from the wallet (B:M-2)", () => {
    expect(t).toMatch(/price stuck far above the market blocks closing by a sale/);
  });

  it("states account v9's rules as version 9's, not as today's", () => {
    for (const phrase of [
      "rounded up",
      "a market's first fee",
      "can't price",
      "line where trims start",
      "price checks in force when you placed the order",
      "Saturday 00:00 to Monday 02:00 UTC",
      "trim or a liquidation takes collateral",
      "trims you switched off stay off",
      "3 LTV points",
    ]) {
      const s = sentenceWith(terms, phrase);
      expect(s, phrase).toBeDefined();
      expect(s, phrase).toMatch(NAMES_V9);
    }
  });

  it("gives older versions' trim bounds and fee powers", () => {
    expect(t).toMatch(/versions 4 to 8 allow up to 10 points, half the debt and 3%/);
    expect(t).not.toMatch(/version 8 accounts allow/);
    expect(t).toMatch(/Versions 7 and 7\.1 apply fee changes at once/);
    expect(t).toMatch(/On versions 1 to 6 we can change the interest share at once, up to 25%/);
    expect(t).toMatch(/From version 7, the contracts cap it at 1% of each trade/);
  });
});

describe("privacy policy", () => {
  it("says the account address is public and linked to the wallet (B:CROPS-review)", () => {
    expect(flat(privacy)).toMatch(/skate9 account's address is derived from your wallet address/);
  });

  it("doesn't promise the in-app switch deletes alert data (B:docs-claims #7)", () => {
    expect(flat(privacy)).not.toContain("until you turn the alerts off");
  });
});

describe("README", () => {
  const r = flat(readme);

  it("lists the keeper's real powers and how to stop them (A:H615)", () => {
    expect(r).not.toContain("no mint or admin rights");
    for (const lever of ["setKeeper(address(0))", "setUpdater(", "setSetter("]) expect(r).toContain(lever);
    expect(r).toMatch(/\| Guardian \|/);
    expect(r).toMatch(/\| Fee recipient \|/);
  });

  it("says where the deployer key really is (B:L-53)", () => {
    expect(r).not.toContain("| Foundry encrypted keystore `skate-deployer` (`~/.foundry/keystores`) |");
    expect(r).toContain("DEPLOYER_PK");
    expect(r).toContain("cast wallet import skate-deployer");
  });

  it("doesn't say the contracts refuse hooked pools on their own (B:docs-claims #12)", () => {
    expect(r).not.toContain("Pools with hooks are refused.");
    expect(r).toMatch(/SDK refuses pools with hooks/);
  });

  it("links the exit page (B:L-41)", () => {
    expect(readme).toContain("(docs/exit-without-skate9.md)");
    expect(contractsReadme).toContain("../docs/exit-without-skate9.md");
  });

  it("doesn't overstate the owner's and keeper's limits on older factories", () => {
    const owner = readme.split(/\r?\n/).find((l) => l.startsWith("| Owner |"));
    expect(owner).toBeDefined();
    expect(owner).toContain("v8: at most 1%, a rise waits `FEE_DELAY`");
    expect(owner).toContain("v7 and v7.1: at most 1%, at once");
    expect(owner).toContain("v1 to v6: interest share up to 25%, at once");
    expect(owner).not.toContain("Move funds");
    expect(r).toMatch(/On v8 and older, the owner can also drop a market's price guard and make itself keeper/);
    expect(r).toMatch(/the LTV ceiling \(v3 and v4 orders have none\)/);
  });

  it("doesn't call the code open source while it has no license (B:L-46)", () => {
    for (const doc of [readme, contractsReadme, feesRoutes, fees]) expect(flat(doc)).not.toMatch(/open-source SDK|open source SDK/i);
  });
});

describe("fee docs", () => {
  it("doesn't say the trim keeper sells what it seizes (B:docs-claims #8)", () => {
    expect(flat(feesRoutes)).not.toContain("The keeper sells the seized collateral and repays from it, so it needs no capital.");
    expect(flat(feesRoutes)).toMatch(/pays in USDG from a float/);
  });

  it("describes account v9's fee rules (A:F-02, A:F-06, B:L-24)", () => {
    const f = flat(fees);
    expect(f).toMatch(/first fee waits `FEE_DELAY` too/);
    expect(f).toMatch(/rounded up/);
    expect(f).toMatch(/can't price the sale/);
    expect(f).toMatch(/including a trim the owner runs on their own position/);
  });

  it("drops 'closing always works' from the demo script (B:docs-claims #13a)", () => {
    expect(flat(demoScript).toLowerCase()).not.toContain("closing always works");
  });

  it("says weekend chunk pauses come with v9", () => {
    expect(sentenceWith(demoScript, "pause chunk fills")).toMatch(NAMES_V9);
  });
});

describe("chain facts", () => {
  it("has a trust section on censorship and issuer powers (B:I-7)", () => {
    const c = flat(chain);
    expect(c).toMatch(/## Trust/);
    expect(c).toMatch(/ArbFilteredTransactionsManager/);
    expect(c).toMatch(/isFrozen/);
    expect(c).toMatch(/adminBurn/);
  });
});

describe("in-app docs", () => {
  it("drops claims the audits found wrong (B:docs-claims #2, #13a; B:L-12)", () => {
    expect(docsRoute).not.toContain("skate9 adds no contracts");
    // The Contracts table lists the vault router and the testnet mocks too (B:docs-claims #2).
    expect(docsRoute).not.toContain("adds one contract per wallet");
    expect(docsRoute).toContain("skate9 adds your account, its factory and a vault router.");
    expect(advanced).not.toContain("so you can always leave");
    expect(sections).not.toContain("in a position under your own address");
    // The accounts row isn't a mock.
    expect(sections).toMatch(/name: "skate9 accounts",[\s\S]{0,120}status: "unaudited"/);
  });

  it("describes account v9's mechanics (A:F-02, B:L-24, B:L-45, B:I-7)", () => {
    const a = flat(advanced);
    for (const fact of [
      "Saturday 00:00 to Monday 02:00 UTC",
      "26 hours",
      "3 LTV points",
      "a fifth of the debt",
      "a market's first fee too",
      "rounded up",
      "your own included",
      "close and reopen",
      "anyone can take it back",
      "refuse or filter",
    ])
      expect(a).toContain(fact);
    expect(advancedRoute).toMatch(/id: "accounts"/);
  });
});

describe("2026-10-29 final review", () => {
  const t = flat(trust);

  it("says the sources are the deployed version, and where the one before's are (F-21)", () => {
    const { version: current } = deployments[46630]!.accounts!;
    const { version: previous } = deployments[46630]!.previousAccounts!;
    expect(t).toContain(`sources in this repo are the deployed account v${current}.`);
    expect(t).toMatch(new RegExp(`The v${previous} sources are at commit \`[0-9a-f]{7,40}\``));
  });

  it("lists every owner setting that takes effect at once (F-21)", () => {
    // The list's items each start with the call they describe.
    const instant = trust.split(/\r?\n/).flatMap((l) => l.match(/^\s+- `(\w+)`/)?.[1] ?? []);
    for (const call of ["setKeeper", "setRouter", "setPreLiquidation", "setPredecessor", "setGuard", "delist", "setClosures", "setGuardian", "setFeeRecipient"]) {
      expect(instant, call).toContain(call);
    }
  });

  it("says what a successor's permission covers and that only the owner takes it back (F-17, F-21)", () => {
    expect(sentenceWith(trust, "every market of the old account")).toMatch(/Morpho permission/);
    for (const doc of [trust, exitDoc]) expect(flat(doc)).toMatch(/no account version takes it back on its own/);
    expect(t).toContain("revokeSuccessor()");
    expect(advanced).toContain("after a move it stays on until you do");
  });

  it("says how a provider on the wrong chain is refused (F-15)", () => {
    expect(sentenceWith(trust, "wrong chain")).toMatch(/chain id/);
  });

  it("says what the app offers when a market has no price at all (F-01)", () => {
    expect(t).toMatch(/can't price at all/);
    expect(t).toMatch(/sell the whole position/);
    expect(flat(exitDoc)).toMatch(/can't price the sale at all/);
    expect(advanced).toContain("If a market's oracle stops answering");
  });

  it("says sales settle what they sell, and only a whole close settles the router's balance, after a sweep (F-02)", () => {
    expect(flat(feesRoutes)).not.toContain("can only add to the proceeds");
    expect(flat(swapRouting)).not.toContain("sales `SETTLE` the router's balance");
    expect(flat(chain)).not.toContain("a V4_SWAP that settles the router's balance");
    expect(flat(readme)).not.toContain("settle balance →");
    expect(flat(readme)).not.toContain("exactly the amount the account prefunds it");
    for (const doc of [feesRoutes, swapRouting, exitDoc]) expect(flat(doc)).toMatch(/whole account close/);
    expect(flat(readme)).toMatch(/pulls exactly/);
  });

  it("gives stock-market chunk orders time to finish over closures (F-05)", () => {
    expect(t).toMatch(/deadline .{0,300}7 days/);
    expect(t).toMatch(/doesn't place the chunks/);
  });

  it("states v11's buy floor and how the keeper sizes fills across a fee change (F-22, D-02, N-3)", () => {
    expect(flat(fees)).toMatch(/what the route swapped/);
    // v11 sizes on the order's own fee and hands a cut's difference back; older accounts size on the fee in force and
    // wait out a rise.
    const v11 = sentenceWith(fees, "On a v11 account the keeper sizes each fill");
    expect(v11).toMatch(/on the order's own fee/);
    expect(v11).toMatch(/goes to the owner/);
    expect(v11).not.toMatch(/higher of the fee now and a rise due/);
    expect(sentenceWith(fees, "On older accounts the keeper")).toMatch(/fee in force .{0,80}holds a fill while a rise is due/);
  });

  it("says only vault markets lack the no-price sale (round 3)", () => {
    const s = sentenceWith(trust, "can't price at all");
    expect(s).not.toContain("not on Earn");
    expect(s).toMatch(/not on vault markets/);
    const a = sentenceWith(advanced, "sell it all");
    expect(a).not.toContain("not on Earn");
    expect(a).toMatch(/not on vault markets/);
  });

  it("says a no-price sale must take the whole position (round 3)", () => {
    expect(sentenceWith(exitDoc, "can't price the sale at all")).toMatch(/sells the whole position/);
    expect(sentenceWith(exitDoc, "A partial sale reverts")).toMatch(/health with the oracle while any debt is left/);
  });

  it("says 'Market closed' follows New York and only 'Fills resume' the factory's window (N-13)", () => {
    const s = sentenceWith(perpFunding, '"Market closed, opens in"');
    expect(s).toMatch(/New York's session/);
    expect(s).toMatch(/only "Fills resume in" follows the factory's own window/);
  });

  it("marks the cost model's fee and pool-fee base as done (D-03)", () => {
    const f = flat(feesRoutes);
    expect(f).not.toContain("charges `swapCostBps` on the borrowed amount only");
    expect(f).not.toContain("fix the pool-fee base");
    expect(sentenceWith(feesRoutes, "`loopCost` in `packages/sdk/src/compare.ts`")).toMatch(/whole notional/);
  });

  it("uses no middle dots", () => {
    for (const doc of [trust, exitDoc, fees, feesRoutes, readme]) expect(doc).not.toContain("·");
  });
});
