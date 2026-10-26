import { robinhoodMainnet, robinhoodTestnet } from "@skate/sdk";
import { describe, expect, it } from "vitest";
import { chainName, chains, explorerAddressUrl, explorerTxUrl, wagmiConfig, walletChainPlan } from "./wagmi";

const ADDR = "0x00000000000000000000000000000000000000aa";

describe("mainnet as a read-only chain (B:L-55)", () => {
  it("is known to wagmi, so a wallet on 4663 isn't 'unsupported'", () => {
    expect(wagmiConfig.chains.map((c) => c.id)).toContain(robinhoodMainnet.id);
  });

  it("isn't one of the app's chains: nothing is read or sent there through the testnet app", () => {
    expect(chains.map((c) => c.id)).not.toContain(robinhoodMainnet.id);
    expect(chains.map((c) => c.id)).toContain(robinhoodTestnet.id);
  });

  it("has explorer links and a name", () => {
    expect(explorerAddressUrl(robinhoodMainnet.id, ADDR)).toBe(`https://robinhoodchain.blockscout.com/address/${ADDR}`);
    expect(explorerTxUrl(robinhoodMainnet.id, "0xabc")).toBe("https://robinhoodchain.blockscout.com/tx/0xabc");
    expect(chainName(robinhoodMainnet.id)).toBe("Robinhood Chain");
  });
});

describe("walletChainPlan: the header in each view (B:L-55)", () => {
  it("mainnet view: never asks to switch, and links mainnet's explorer", () => {
    for (const status of ["ok", "unsupported", "not-deployed"] as const)
      expect(walletChainPlan("mainnet", status, robinhoodTestnet.id)).toEqual({ switchTo: null, explorerChainId: robinhoodMainnet.id });
  });

  it("testnet view: a wallet on another chain is asked to switch to testnet", () => {
    expect(walletChainPlan("testnet", "unsupported", robinhoodTestnet.id)).toEqual({
      switchTo: robinhoodTestnet.id,
      explorerChainId: robinhoodTestnet.id,
    });
  });

  it("testnet view: a wallet on testnet is left alone", () => {
    expect(walletChainPlan("testnet", "ok", robinhoodTestnet.id)).toEqual({ switchTo: null, explorerChainId: robinhoodTestnet.id });
  });
});
