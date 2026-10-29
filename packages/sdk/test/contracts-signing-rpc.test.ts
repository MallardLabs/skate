/**
 * The signing scripts' RPC (scripts/testnet-rpc.ts): nothing is read for a transaction or signed until the endpoint
 * says it is on Robinhood Chain Testnet, and a signed transaction carries 46630 whatever eth_fillTransaction answers.
 */
import { createPublicClient, createWalletClient, custom, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { robinhoodTestnet } from "../src";
import { chainBound } from "../scripts/testnet-rpc";

const signer = privateKeyToAccount(`0x${"11".repeat(32)}`);
const to = "0x000000000000000000000000000000000000dEaD";
// Everything a send needs is given, so the only RPC calls are the chain check, the fill and the send.
const tx = { to, data: "0x" as Hex, gas: 21_000n, nonce: 5, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1n } as const;

/** An RPC on chain `chainId` whose eth_fillTransaction answers `fillChainId`; records each method and the raw sends. */
function fakeRpc(chainId: number, fillChainId = chainId) {
  const methods: string[] = [];
  const raw: Hex[] = [];
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      methods.push(method);
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_fillTransaction") {
        const filled = { type: "0x2", chainId: `0x${fillChainId.toString(16)}`, nonce: "0x5", gas: "0x5208", maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1", to, from: signer.address, value: "0x0", input: "0x" };
        return { raw: "0x", tx: filled };
      }
      if (method === "eth_sendRawTransaction") {
        raw.push((params as Hex[])[0]!);
        return `0x${"ab".repeat(32)}`;
      }
      if (method === "eth_getBlockByNumber") return { number: "0x10", timestamp: "0x6543", baseFeePerGas: "0x1", hash: `0x${"cd".repeat(32)}`, transactions: [] };
      throw new Error(`unexpected ${method}`);
    },
  });
  return { methods, raw, transport };
}

describe("signing scripts' RPC (audit 2026-10-24 #15)", () => {
  it("refuses an RPC on another chain before anything is read or sent", async () => {
    const rpc = fakeRpc(4663);
    const transport = chainBound(robinhoodTestnet, rpc.transport);
    const client = createPublicClient({ chain: robinhoodTestnet, transport });
    const wallet = createWalletClient({ chain: robinhoodTestnet, transport, account: signer });

    await expect(wallet.sendTransaction(tx)).rejects.toThrow(/chain 4663, not Robinhood Chain Testnet \(46630\)/);
    await expect(client.getBlock()).rejects.toThrow(/chain 4663/);
    expect(rpc.raw, "nothing was sent").toEqual([]);
    // One check per client (the wallet's and the reader's).
    expect(rpc.methods, "only the chain check reached the RPC").toEqual(["eth_chainId", "eth_chainId"]);
  });

  it("signs for 46630 when eth_fillTransaction names another chain", async () => {
    const rpc = fakeRpc(robinhoodTestnet.id, 4663);
    const wallet = createWalletClient({ chain: robinhoodTestnet, transport: chainBound(robinhoodTestnet, rpc.transport), account: signer });

    await wallet.sendTransaction(tx);
    expect(rpc.raw).toHaveLength(1);
    expect(parseTransaction(rpc.raw[0]!).chainId, "the signed chain id").toBe(robinhoodTestnet.id);
    expect(rpc.methods, "the fill never reached the RPC").not.toContain("eth_fillTransaction");
  });

  it("checks the chain once and then passes requests through", async () => {
    const rpc = fakeRpc(robinhoodTestnet.id);
    const client = createPublicClient({ chain: robinhoodTestnet, transport: chainBound(robinhoodTestnet, rpc.transport) });

    await client.getBlock();
    await client.getBlock();
    expect(rpc.methods).toEqual(["eth_chainId", "eth_getBlockByNumber", "eth_getBlockByNumber"]);
  });
});
