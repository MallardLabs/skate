import { authorizationTypedData, robinhoodMainnet, robinhoodTestnet } from "@skate/sdk";
import { custom, getAddress, recoverTypedDataAddress, toHex, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { makeIo } from "./tx";
import { chainName, chains, devKeyClient, explorerAddressUrl, explorerTxUrl, wagmiConfig, walletChainPlan } from "./wagmi";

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

describe("the dev-key wallet signs locally under the runner's account pin (2026-10-29 final F-14)", () => {
  const HASH = `0x${"ab".repeat(32)}` as Hash;
  const TO = getAddress("0xcf29Ee7592dDb1E5F422E1F5963DF40a597550e2");

  /** The dev-key connector over a public RPC that answers reads and refuses to sign (it holds no keys). */
  function devKeyWorld() {
    const account = privateKeyToAccount(generatePrivateKey());
    const asked: string[] = [];
    const rpc = custom({
      request: async ({ method }: { method: string }) => {
        asked.push(method);
        switch (method) {
          case "eth_chainId":
            return toHex(robinhoodTestnet.id);
          case "eth_getTransactionCount":
            return "0x0";
          case "eth_getBlockByNumber":
            return { number: "0x1", baseFeePerGas: "0x1", timestamp: "0x1", hash: HASH, transactions: [] };
          case "eth_maxPriorityFeePerGas":
            return "0x1";
          case "eth_gasPrice":
            return "0x2";
          case "eth_estimateGas":
            return "0x5208";
          case "eth_sendRawTransaction":
            return HASH;
          default:
            throw Object.assign(new Error(`the method ${method} does not exist/is not available`), { code: -32601 });
        }
      },
    });
    const client = devKeyClient(account, robinhoodTestnet, rpc);
    const connector = {
      id: "dev-key",
      uid: "dev",
      getChainId: async () => robinhoodTestnet.id,
      getAccounts: async () => [account.address],
      getProvider: async () => ({ request: async () => null }),
      getClient: async () => client,
    };
    const config = {
      chains: [robinhoodTestnet],
      getClient: () => client,
      state: { current: "dev", status: "connected", connections: new Map([["dev", { accounts: [account.address], chainId: robinhoodTestnet.id, connector }]]) },
    };
    return { account, asked, config };
  }

  it("sends, approves and signs Morpho's authorization with its own key, never asking the RPC to", async () => {
    const w = devKeyWorld();
    const io = makeIo(w.config as never, robinhoodTestnet.id, {} as never, w.account.address);
    expect(await io.send({ to: TO, data: "0x1234" }, 100_000n)).toBe(HASH);
    expect(await io.approve(TO, TO, 1n)).toBe(HASH);
    const typed = authorizationTypedData({
      chainId: robinhoodTestnet.id,
      morpho: getAddress("0x75150280a26Fda23697E4B06fe9DB46A4ce1D2A2"),
      authorizer: w.account.address,
      authorized: TO,
      isAuthorized: true,
      nonce: 0n,
      deadline: 1n,
    });
    const sig = await io.sign(typed);
    expect(await recoverTypedDataAddress({ ...typed, signature: sig } as never)).toBe(w.account.address);
    expect(w.asked).toContain("eth_sendRawTransaction");
    expect(w.asked).not.toContain("eth_sendTransaction");
    expect(w.asked).not.toContain("eth_signTypedData_v4");
  });

  it("refuses to sign for any account but its own", async () => {
    const w = devKeyWorld();
    const io = makeIo(w.config as never, robinhoodTestnet.id, {} as never, TO);
    await expect(io.send({ to: TO, data: "0x1234" }, 100_000n)).rejects.toThrow();
    await expect(io.sign({ domain: {}, types: {}, primaryType: "x", message: {} } as never)).rejects.toThrow();
    expect(w.asked).not.toContain("eth_sendRawTransaction");
  });
});
