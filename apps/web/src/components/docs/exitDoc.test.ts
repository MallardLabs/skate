import { toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import deployment from "../../../../../contracts/deployments/46630.json";
import exitDoc from "../../../../../docs/exit-without-skate9.md?raw";

// B:L-41: every exit works without the app. The page gives one call per exit, checked against the deployed ABIs.

/** Collapses whitespace, so a check doesn't depend on where a line wraps. */
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("exit without skate9 (B:L-41, B:I-11, B:M-2)", () => {
  /** Every `cast send <to> "<signature>"` in the page. */
  const sends = [...exitDoc.matchAll(/cast send \S+ "([^"]+)"/g)].map((m) => m[1]!);
  /** Selectors read from the deployed v8 and v7.1 account implementations, testnet Morpho and USDG (2026-10-21). */
  const DEPLOYED: Record<string, string> = {
    "0xc6b5c569": "account repay",
    "0x0433ffa3": "account reduce",
    "0x7489ec23": "account cancelOrder",
    "0xf4b91bb1": "account expireOrder",
    "0xd91632dc": "account setTrims",
    "0xebdb0caf": "account revokeSuccessor",
    "0x01681a62": "account sweep",
    "0x20b76e81": "Morpho repay",
    "0x095ea7b3": "ERC-20 approve",
  };

  it("has one call per exit", () => {
    const names = new Set(sends.map((s) => s.slice(0, s.indexOf("("))));
    for (const name of ["repay", "reduce", "cancelOrder", "setTrims", "revokeSuccessor", "sweep", "approve"]) expect(names).toContain(name);
    // repay with withdrawCollateral (a close from the wallet), and Morpho's repay on the account's behalf (a frozen account).
    expect(exitDoc).toMatch(/cast max-uint\),\$\(cast max-uint\)\)"/);
    expect(exitDoc).toMatch(/cast send \$MORPHO "repay\(/);
    expect(exitDoc).toMatch(/accountOf\(address\)/);
  });

  it("only uses signatures the deployed contracts have", () => {
    for (const sig of sends) expect(DEPLOYED, sig).toHaveProperty(toFunctionSelector(sig));
  });

  it("lists every account factory in the deployment file, by version", () => {
    // A new version's deploy adds a row here too: this fails until the page lists it.
    const factories = [
      { factory: deployment.accountFactory, version: deployment.accountVersion ?? 8 },
      { factory: deployment.previousAccountFactory, version: deployment.previousAccountVersion ?? 7.1 },
      ...(deployment.olderAccountFactories ?? []),
    ];
    for (const f of factories) expect(exitDoc).toContain(`| ${f.version} | \`${f.factory}\` |`);
    expect(exitDoc).toContain(deployment.morpho);
    expect(exitDoc).toContain(deployment.usdg);
  });

  it("covers the stuck-price sale and the withdraw, sell, repay loop", () => {
    const e = flat(exitDoc);
    expect(e).toMatch(/Withdraw, sell, repay/);
    expect(e).toMatch(/frozen/);
    expect(e).toMatch(/close it and open it again from the new wallet/);
  });
});
