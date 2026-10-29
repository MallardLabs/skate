import { readFileSync } from "node:fs";
import { robinhoodMainnet, robinhoodTestnet } from "@skate/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A localStorage stand-in; `broken` makes every call throw, like a blocked or sandboxed browser. */
function stubStorage(broken = false) {
  const m = new Map<string, string>();
  const fail = () => {
    throw new Error("SecurityError");
  };
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (broken ? fail() : (m.get(k) ?? null)),
    setItem: (k: string, v: string) => (broken ? fail() : void m.set(k, v)),
    removeItem: (k: string) => (broken ? fail() : void m.delete(k)),
  });
  return m;
}

/** The URLs a transport tries, in order. */
const urlsOf = (t: { value?: { transports?: Array<{ value?: { url?: string } }> } }) => t.value?.transports?.map((x) => x.value?.url);

/** A fresh import of wagmi.ts reloads RainbowKit and the connectors: several seconds, more beside the build test. */
const IMPORT_TIMEOUT = 60_000;

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("custom RPC per chain (B:L-44)", () => {
  it("saves and reads one per chain", async () => {
    stubStorage();
    const { customRpc, setCustomRpc } = await import("./network");
    expect(setCustomRpc(robinhoodTestnet.id, "https://my-node.example/rpc")).toBe(true);
    expect(customRpc(robinhoodTestnet.id)).toBe("https://my-node.example/rpc");
    expect(customRpc(robinhoodMainnet.id)).toBeNull();
    expect(setCustomRpc(robinhoodTestnet.id, null)).toBe(true);
    expect(customRpc(robinhoodTestnet.id)).toBeNull();
  });

  it("takes https only, which the page's CSP lets it reach, a local node's plain http included (2026-10-29 S-18)", async () => {
    stubStorage();
    const { isRpcUrl, saveCustomRpc } = await import("./network");
    const headers = readFileSync(new URL("../../public/_headers", import.meta.url), "utf8");
    const connect = /connect-src ([^;]+);/.exec(headers)![1]!.split(" ");
    expect(connect).not.toContain("http:");
    for (const u of ["https://rpc.example", "https://127.0.0.1:8545"]) {
      expect(isRpcUrl(u), u).toBe(true);
      expect(connect).toContain(new URL(u).protocol);
    }
    for (const u of ["http://127.0.0.1:8545", "http://localhost:8545", "http://[::1]:8545", "http://rpc.example", "javascript:alert(1)", "wss://rpc.example", "ftp://x", "not a url", ""]) {
      expect(isRpcUrl(u), u).toBe(false);
    }
    // Refused before it's asked anything, with the form's "Use an https URL."
    expect(await saveCustomRpc(robinhoodTestnet.id, "http://localhost:8545")).toBe("url");
  });

  it("refuses to save a bad URL and ignores one already stored", async () => {
    const m = stubStorage();
    const { customRpc, setCustomRpc } = await import("./network");
    expect(() => setCustomRpc(robinhoodTestnet.id, "http://rpc.example")).toThrow();
    m.set(`skate9:rpc:${robinhoodTestnet.id}`, "javascript:alert(1)");
    expect(customRpc(robinhoodTestnet.id)).toBeNull();
  });

  describe("saves only an RPC on that chain (2026-10-24 #14, #21)", () => {
    /** An RPC that answers eth_chainId with `chainId` (or fails), counting the calls. */
    const rpc = (chainId: number | null) => {
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
        calls.push(`${url} ${(JSON.parse(init.body) as { method: string }).method}`);
        if (chainId === null) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(init.body).id, result: `0x${chainId.toString(16)}` }), {
          headers: { "content-type": "application/json" },
        });
      });
      return calls;
    };

    it("refuses another chain's RPC, and one that doesn't answer", async () => {
      const m = stubStorage();
      const { saveCustomRpc } = await import("./network");
      rpc(robinhoodMainnet.id);
      expect(await saveCustomRpc(robinhoodTestnet.id, "https://mainnet-node.example")).toBe("chain");
      rpc(null);
      expect(await saveCustomRpc(robinhoodTestnet.id, "https://down.example")).toBe("unreachable");
      expect(m.has(`skate9:rpc:${robinhoodTestnet.id}`)).toBe(false);
    });

    it("saves one on the chain, and clears without asking", async () => {
      const m = stubStorage();
      const { customRpc, saveCustomRpc } = await import("./network");
      const calls = rpc(robinhoodTestnet.id);
      expect(await saveCustomRpc(robinhoodTestnet.id, "https://my-node.example")).toBeNull();
      expect(customRpc(robinhoodTestnet.id)).toBe("https://my-node.example");
      expect(calls).toEqual(["https://my-node.example/ eth_chainId"]);
      expect(await saveCustomRpc(robinhoodTestnet.id, null)).toBeNull();
      expect(m.size).toBe(0);
      expect(calls).toHaveLength(1);
      expect(await saveCustomRpc(robinhoodTestnet.id, "http://rpc.example")).toBe("url");
    });
  });

  it("works without storage", async () => {
    stubStorage(true);
    const { customRpc, setCustomRpc } = await import("./network");
    expect(customRpc(robinhoodTestnet.id)).toBeNull();
    expect(setCustomRpc(robinhoodTestnet.id, "https://my-node.example")).toBe(false);
  });

  it("puts the browser's RPC first, then the build's, then the chain's own", async () => {
    stubStorage().set(`skate9:rpc:${robinhoodTestnet.id}`, "https://my-node.example");
    const { rpcTransport } = await import("./network");
    const t = rpcTransport(robinhoodTestnet, "https://build.example")({ chain: robinhoodTestnet });
    expect(urlsOf(t)).toEqual(["https://my-node.example", "https://build.example", "https://rpc.testnet.chain.robinhood.com"]);
    const plain = rpcTransport(robinhoodMainnet)({ chain: robinhoodMainnet });
    expect(urlsOf(plain)).toEqual(["https://rpc.mainnet.chain.robinhood.com"]);
  });

  it("feeds wagmi's testnet transport", async () => {
    stubStorage().set(`skate9:rpc:${robinhoodTestnet.id}`, "https://my-node.example");
    const { wagmiConfig } = await import("./wagmi");
    const client = wagmiConfig.getClient({ chainId: robinhoodTestnet.id });
    expect(urlsOf({ value: client.transport as never })).toEqual(["https://my-node.example", "https://rpc.testnet.chain.robinhood.com"]);
  }, IMPORT_TIMEOUT);

  it("feeds the mainnet view's client", async () => {
    stubStorage().set(`skate9:rpc:${robinhoodMainnet.id}`, "https://my-mainnet.example");
    const { mainnetClient } = await import("./mainnet");
    expect(urlsOf({ value: mainnetClient.transport as never })).toEqual(["https://my-mainnet.example", "https://rpc.mainnet.chain.robinhood.com"]);
  }, IMPORT_TIMEOUT);
});
