import { deployments, type SkateDeployment } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AccountRules, AddressList, ExitCalls, MevGuards, ResidualRisks } from "./AdvancedSections";

// The Advanced page says "Live from Robinhood Chain testnet", so it shows the rules of the account version that's live
// there, not the next one. v9's rules show once the deployment file names version 9.

const live = deployments[46630]!;
const atVersion = (version: number): SkateDeployment => ({ ...live, accounts: { ...live.accounts!, version } });

/** Visible text: tags stripped, entities decoded, whitespace collapsed. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

/** What only account v9 does. */
const V9_ONLY = [
  "rounded up",
  "first fee",
  "highest LTV",
  "placed under",
  "line where trims start",
  "Saturday 00:00 to Monday 02:00 UTC",
  "3 LTV points",
  "a fifth of the debt",
  "anyone can take it back",
];

describe("account rules follow the live account version", () => {
  it("shows v8's rules while v8 is live", () => {
    const t = text(renderToStaticMarkup(<AccountRules deployment={atVersion(8)} />));
    for (const rule of V9_ONLY) expect(t, rule).not.toContain(rule);
    expect(t).toContain("10 LTV points");
    expect(t).toContain("half the debt");
    expect(t).toContain("at most 3%");
    expect(t).toContain("account v8");
  });

  it("shows v9's rules once v9 is live", () => {
    const t = text(renderToStaticMarkup(<AccountRules deployment={atVersion(9)} />));
    for (const rule of V9_ONLY) expect(t, rule).toContain(rule);
    expect(t).not.toContain("10 LTV points");
    expect(t).toContain("account v9");
  });
});

describe("MEV guards follow the live account version", () => {
  it("doesn't credit v8's factory with v9's pool and session checks", () => {
    const t = text(renderToStaticMarkup(<MevGuards deployment={atVersion(8)} />));
    expect(t).not.toContain("won't guard a hooked pool");
    expect(t).not.toContain("26 hours while their market is open");
    expect(t).toContain("Stocks get 100 hours");
  });

  it("names them once v9 is live", () => {
    const t = text(renderToStaticMarkup(<MevGuards deployment={atVersion(9)} />));
    expect(t).toContain("won't guard a hooked pool");
    expect(t).toContain("26 hours while their market is open");
  });
});

describe("exit calls find the account on each version's factory", () => {
  it("labels the current factory's version and adds the previous one", () => {
    const t = text(renderToStaticMarkup(<ExitCalls deployment={live} />));
    const prev = live.previousAccounts!;
    expect(t).toContain(`# your account on v${live.accounts!.version}`);
    expect(t).toContain(`cast call ${live.accounts!.factory} "accountOf(address)(address)" <wallet>`);
    expect(t).toContain(`on v${prev.version}`);
    expect(t).toContain(`cast call ${prev.factory} "accountOf(address)(address)" <wallet>`);
  });

  it("lists every account factory under Contracts, by version", () => {
    const html = renderToStaticMarkup(<AddressList deployment={live} chainId={46630} explorer="https://explorer.test" />);
    const t = text(html);
    expect(live.olderAccounts.length).toBeGreaterThan(0);
    for (const a of [live.accounts!, live.previousAccounts!, ...live.olderAccounts]) {
      expect(t).toContain(`Account factory v${a.version}`);
      expect(html).toContain(`https://explorer.test/address/${a.factory}`);
    }
  });
});

describe("what can stop fills and who can change them (2026-10-29 S-09, T-01)", () => {
  it("names every pause on stock fills: the weekend, Base's Friday close, holidays and the holiday list's end", () => {
    const t = text(renderToStaticMarkup(<AccountRules deployment={atVersion(10)} />));
    for (const fact of ["Saturday 00:00 to Monday 02:00 UTC", "on Base from Friday 20:00 UTC", "holidays skate9 schedules", "holiday list runs out", "26 hours"]) {
      expect(t, fact).toContain(fact);
    }
  });

  it("names the owner's instant powers over live orders and the exit that needs no price", () => {
    const t = text(renderToStaticMarkup(<ResidualRisks />));
    expect(t).toContain("switch the keeper, swap routers and trim contract at once, live orders included");
    expect(t).toContain("each order's limits");
    expect(t).toContain("repay from your wallet, then withdraw");
    expect(t).not.toContain("·");
  });
});
