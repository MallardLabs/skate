// What the keeper signs is bound to the chain it sends on (lead #24 of the 2026-10-24 audit): an RPC that fills the
// transaction in (eth_fillTransaction) can't choose its chain id, gas or fees.
import { encodeFunctionData, parseTransaction, type TransactionSerializableEIP1559 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetKeeperRpcFailures } from '../src/keeper/chain';
import { BASE_SEPOLIA, chainSigningSender, ROBINHOOD_TESTNET } from '../src/keeper/chains';
import { FEED_ABI } from '../src/keeper/config';
import { GAS_CAPS, MAX_FEE_PER_GAS } from '../src/keeper/send';
import { runVaultRates } from '../src/vaults/run';
import { fakeFetch, fakeState, KEEPER_PK, MAINNET, PRIMARY, testDeployment, THIRD, type Endpoint, type FakeState } from './keeper-fake-chain';

beforeEach(() => {
  forgetKeeperRpcFailures();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type RpcTx = Record<string, string | undefined>;
/** How an RPC answers eth_fillTransaction: a JSON-RPC error, or the filled transaction from the request. */
type Fill = { error: { code: number; message: string } } | ((req: RpcTx) => RpcTx);

/**
 * fakeFetch, with RPCs that answer eth_fillTransaction as `fills` says (as a geth node does, and Base Sepolia's
 * publicnode does), and every raw transaction sent kept parsed.
 */
function filling(s: FakeState, endpoints: Record<string, Endpoint>, fills: Record<string, Fill>) {
  const inner = fakeFetch(s, endpoints);
  const signed: TransactionSerializableEIP1559[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).replace(/\/$/, '');
    const body = JSON.parse(String(init?.body));
    if (!Array.isArray(body) && body.method === 'eth_fillTransaction') {
      const fill = fills[url] ?? { error: { code: -32601, message: 'the method eth_fillTransaction does not exist/is not available' } };
      const out = typeof fill === 'function' ? { result: { raw: '0x', tx: fill(body.params[0]) } } : fill;
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...out }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (!Array.isArray(body) && body.method === 'eth_sendRawTransaction') signed.push(parseTransaction(body.params[0]) as TransactionSerializableEIP1559);
    return inner(input, init);
  };
  return { fetch, signed };
}

/** The request back as a node on chain `chainId` fills it. */
const onChain = (chainId: number, extra: RpcTx = {}) => (req: RpcTx): RpcTx => ({
  type: '0x2',
  chainId: `0x${chainId.toString(16)}`,
  nonce: req.nonce ?? '0x0',
  to: req.to,
  input: req.data ?? req.input ?? '0x',
  value: '0x0',
  gas: req.gas ?? '0x5208',
  maxFeePerGas: req.maxFeePerGas ?? '0x1',
  maxPriorityFeePerGas: req.maxPriorityFeePerGas ?? '0x0',
  ...extra,
});

/** A vault rate run that sets the testnet vault's rate once. */
function vaultChain(): FakeState {
  const s = fakeState(testDeployment());
  s.vsr[MAINNET] = 1_000_000_001_182_641_576_793_209_935n;
  return s;
}
const VAULT_ENV = { KEEPER_PK, TESTNET_RPC_URL: PRIMARY, MAINNET_RPC_URL: MAINNET };

describe('keeper sends sign for the chain they go to', () => {
  it('Robinhood Chain testnet: a signing RPC on another chain (KEEPER_RPC_URL set to mainnet) fills in its own chain id', async () => {
    const s = vaultChain();
    const f = filling(s, { [PRIMARY]: {}, [MAINNET]: {} }, { [PRIMARY]: onChain(4663) });
    vi.stubGlobal('fetch', f.fetch);
    await runVaultRates(VAULT_ENV, { deployment: s.d });
    expect(f.signed.map((t) => t.chainId)).toEqual([46630]);
  });

  it("a fill with a fee payer's signature can't lift the gas or fees past the keeper's caps", async () => {
    const s = vaultChain();
    const inflated = { gas: '0x989680', maxFeePerGas: '0xe8d4a51000', maxPriorityFeePerGas: '0xe8d4a51000', feePayerSignature: '0x11' };
    const f = filling(s, { [PRIMARY]: {}, [MAINNET]: {} }, { [PRIMARY]: onChain(46630, inflated) });
    vi.stubGlobal('fetch', f.fetch);
    await runVaultRates(VAULT_ENV, { deployment: s.d });
    expect(f.signed).toHaveLength(1);
    expect(f.signed[0]!.gas).toBeLessThanOrEqual(GAS_CAPS.vsr);
    expect(f.signed[0]!.maxFeePerGas).toBeLessThanOrEqual(MAX_FEE_PER_GAS);
    // A zero tip is an empty RLP field, which parses back as undefined.
    expect(f.signed[0]!.maxPriorityFeePerGas ?? 0n).toBe(0n);
  });

  it("Base Sepolia: a fallback RPC that fills transactions can't choose the chain id (Base's own refuses the method)", async () => {
    const s = fakeState(testDeployment());
    const f = filling(s, { [PRIMARY]: {}, [THIRD]: {} }, {
      [PRIMARY]: { error: { code: -32611, message: 'rejected due to request filter settings' } },
      [THIRD]: onChain(8453),
    });
    vi.stubGlobal('fetch', f.fetch);
    const { send } = chainSigningSender({ KEEPER_PK, BASE_SEPOLIA_RPC_URL: `${PRIMARY},${THIRD}` }, privateKeyToAccount(KEEPER_PK), BASE_SEPOLIA);
    await send('0x00000000000000000000000000000000000fee01', encodeFunctionData({ abi: FEED_ABI, functionName: 'setAnswer', args: [1n, 1n] }), 'feed');
    expect(f.signed.map((t) => t.chainId)).toEqual([84532]);
  });

  it("Base Sepolia: tips at least BASE_SEPOLIA.minTipWei, as Base's sequencer orders by tip; Robinhood Chain none (2026-10-29 lead b)", async () => {
    for (const chain of [BASE_SEPOLIA, ROBINHOOD_TESTNET]) {
      forgetKeeperRpcFailures();
      const s = fakeState(testDeployment());
      const f = filling(s, { [PRIMARY]: {} }, {});
      vi.stubGlobal('fetch', f.fetch);
      const { send } = chainSigningSender({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, BASE_SEPOLIA_RPC_URL: PRIMARY }, privateKeyToAccount(KEEPER_PK), chain);
      await send('0x00000000000000000000000000000000000fee01', encodeFunctionData({ abi: FEED_ABI, functionName: 'setAnswer', args: [1n, 1n] }), 'feed');
      const [tx] = f.signed;
      expect(tx!.maxPriorityFeePerGas ?? 0n).toBe(chain === BASE_SEPOLIA ? 1_000_000n : 0n);
      expect(tx!.maxFeePerGas! - (tx!.maxPriorityFeePerGas ?? 0n)).toBeGreaterThan(0n); // the base fee's room is kept
      expect(tx!.maxFeePerGas).toBeLessThanOrEqual(MAX_FEE_PER_GAS);
    }
  });

  it('every keeper chain signs with its own id', async () => {
    for (const chain of [ROBINHOOD_TESTNET, BASE_SEPOLIA]) {
      forgetKeeperRpcFailures();
      const s = fakeState(testDeployment());
      const f = filling(s, { [PRIMARY]: {} }, { [PRIMARY]: onChain(1) });
      vi.stubGlobal('fetch', f.fetch);
      const { send } = chainSigningSender({ KEEPER_PK, TESTNET_RPC_URL: PRIMARY, BASE_SEPOLIA_RPC_URL: PRIMARY }, privateKeyToAccount(KEEPER_PK), chain);
      await send('0x00000000000000000000000000000000000fee01', encodeFunctionData({ abi: FEED_ABI, functionName: 'setAnswer', args: [1n, 1n] }), 'feed');
      expect(f.signed.map((t) => t.chainId)).toEqual([chain.id]);
    }
  });
});
