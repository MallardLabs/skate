/**
 * The RPC the signing scripts read and send through: RH_TESTNET_RPC_URL, or Robinhood's public testnet RPC.
 */
import { http, MethodNotFoundRpcError, type Chain, type Transport } from "viem";
import { robinhoodTestnet } from "../src";

/**
 * `inner`, held to `chain`: the first request waits for eth_chainId to answer `chain.id`, and if it doesn't, that
 * request and every later one fail, so nothing is read for a transaction or signed from another chain's RPC. It also
 * refuses eth_fillTransaction: viem's sendTransaction signs the chain id that call answers, not the client's chain.
 * Refused, viem fills nonce, gas and fees with the usual calls and signs for `chain.id`.
 */
export function chainBound(chain: Chain, inner: Transport): Transport {
  return (opts) => {
    const t = inner(opts);
    let checked: Promise<void> | undefined;
    const check = () =>
      (checked ??= (async () => {
        const id = Number(await t.request({ method: "eth_chainId" }));
        if (id !== chain.id) throw new Error(`The RPC is on chain ${id}, not ${chain.name} (${chain.id}): check RH_TESTNET_RPC_URL`);
      })());
    const request = (async (args, options) => {
      await check();
      if (args.method === "eth_fillTransaction") throw new MethodNotFoundRpcError(new Error("eth_fillTransaction is not used here"));
      return t.request(args, options);
    }) as typeof t.request;
    return { ...t, request };
  };
}

/** The testnet RPC, held to Robinhood Chain Testnet. */
export const testnetTransport = () =>
  chainBound(robinhoodTestnet, http(process.env.RH_TESTNET_RPC_URL ?? robinhoodTestnet.rpcUrls.default.http[0]));
