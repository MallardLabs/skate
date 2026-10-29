// How the keeper sends: every step's transactions go through one sender per run, which bounds what an RPC's answers
// can make it pay (gas and fee caps) and keeps its nonce in step with the chain.
import { BaseError, keccak256, NonceTooHighError, NonceTooLowError, type Address, type Chain, type Hex, type PrivateKeyAccount, type PublicClient } from 'viem';

/**
 * The most gas each kind of keeper transaction may take. An estimate past its cap is refused, so a lying RPC (or a
 * contract that isn't what the keeper thinks) can't burn the keeper's ETH. Each is several times what it uses on
 * testnet: setAnswer about 41k, alignAll up to about 400k, preLiquidate about 205k, fillChunk about 460k,
 * expireOrder about 146k.
 */
export const GAS_CAPS = {
  feed: 120_000n,
  align: 2_000_000n,
  approve: 100_000n,
  trim: 500_000n,
  sync: 300_000n,
  fill: 1_200_000n,
  expire: 300_000n,
  borrow: 500_000n,
  repay: 500_000n,
  redeem: 400_000n,
  vsr: 150_000n,
  // The Base mirror keeper (src/mirror): token mints, Morpho supply, withdraw and collateral, the mirror IRM's batched
  // setRates (an accrual per market) and a B20 multiplier.
  mint: 200_000n,
  supply: 400_000n,
  withdraw: 400_000n,
  collateral: 400_000n,
  rate: 1_500_000n,
  multiplier: 200_000n,
  // The mirror router's setQuotes, every market at once.
  quotes: 600_000n,
} as const;

export type SendKind = keyof typeof GAS_CAPS;

/**
 * The most the keeper pays per gas, its tip included: 100 times testnet's 0.01 gwei. No tip where the sequencer is
 * first come, first served (Robinhood Chain); see keeperSender's `minTip` for one that orders by tip.
 */
export const MAX_FEE_PER_GAS = 1_000_000_000n;

/** A send the chain refused for its nonce twice in a row: wait for the next run, it isn't the transaction's fault. */
export class NonceError extends Error {
  constructor(cause: unknown) {
    super(`Nonce refused twice: ${(cause as Error)?.message?.split('\n')[0] ?? String(cause)}`);
    this.name = 'NonceError';
  }
}

export function isNonceError(err: unknown): boolean {
  if (err instanceof BaseError && err.walk((e) => e instanceof NonceTooLowError || e instanceof NonceTooHighError)) return true;
  return /nonce too (low|high)|invalid nonce|nonce has already been used/i.test((err as Error)?.message ?? String(err));
}

export interface KeeperTx {
  to: Address;
  data: Hex;
  gas: bigint;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export type Sender = (to: Address, data: Hex, kind: SendKind) => Promise<Hex>;

/**
 * Signs each of keeperSender's transactions here for `chain` and sends it raw: what is signed is exactly what
 * keeperSender chose, the chain id included. viem's sendTransaction first asks the RPC to fill a transaction in
 * (eth_fillTransaction) and signs the chain id it answers, and, with a fee payer's signature, its gas and fees too.
 *
 * A send that fails may still have reached the chain: the node took it, its answer timed out, and the transport's
 * retry (or the next RPC) was told "nonce too low" or "already known". So a failed send first asks for this very
 * transaction by its hash, and returns that hash when the chain has it: keeperSender would otherwise send the call
 * again with the next nonce (2026-10-29 audit, lead a).
 */
export function signAndSend(client: Pick<PublicClient, 'sendRawTransaction' | 'getTransaction'>, account: PrivateKeyAccount, chain: Chain) {
  return async (tx: KeeperTx): Promise<Hex> => {
    const serializedTransaction = await account.signTransaction({ ...tx, chainId: chain.id, type: 'eip1559' }, { serializer: chain.serializers?.transaction });
    try {
      return await client.sendRawTransaction({ serializedTransaction });
    } catch (err) {
      const hash = keccak256(serializedTransaction);
      if (await client.getTransaction({ hash }).then(() => true, () => false)) return hash;
      throw err;
    }
  };
}

/** How long to wait for a receipt: `capMs`, but never past the minute's `deadline` (and at least a second). */
export const receiptWait = (capMs: number, deadline?: number): number => Math.max(1_000, Math.min(capMs, (deadline ?? Infinity) - Date.now()));

/**
 * Sends from the keeper back to back, counting its nonce here. Each send's gas estimate runs first, so one that would
 * revert never takes a nonce. The limit is the estimate plus 30% (interest accrued between the estimate and the block
 * can make a call cost more), never past its kind's cap; fees are read once a run and capped. Only a failed send makes
 * the next one read the nonce again. A nonce the chain refuses (another run's transactions landed meanwhile) is read
 * again and the send tried once more; refused again, it throws NonceError.
 *
 * `minTip` (wei per gas), for a chain whose sequencer orders by tip (Base): the tip is the RPC's suggestion, at least
 * that, so a send isn't left waiting behind tipped ones while every later nonce waits on it; the fee cap holds with it.
 * Null: no tip.
 */
export function keeperSender(
  client: Pick<PublicClient, 'estimateGas' | 'getTransactionCount' | 'estimateFeesPerGas'>,
  from: Address,
  sendTransaction: (tx: KeeperTx) => Promise<Hex>,
  minTip: bigint | null = null,
): Sender {
  let nonce: number | null = null;
  let fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | null = null;
  const pendingNonce = () => client.getTransactionCount({ address: from, blockTag: 'pending' });
  return async (to, data, kind) => {
    const cap = GAS_CAPS[kind];
    const estimate = await client.estimateGas({ account: from, to, data });
    if (estimate > cap) throw new Error(`Gas estimate ${estimate} is over the ${kind} cap (${cap})`);
    const padded = (estimate * 13n) / 10n;
    const gas = padded < cap ? padded : cap;
    if (!fees) {
      const f = await client.estimateFeesPerGas();
      // The estimate's maxFeePerGas is the base fee with room to rise, plus the suggested tip: swap in the tip paid.
      const suggested = f.maxPriorityFeePerGas ?? 0n;
      const tip = minTip === null ? 0n : suggested > minTip ? suggested : minTip;
      fees = { maxFeePerGas: f.maxFeePerGas + (tip > suggested ? tip - suggested : 0n), maxPriorityFeePerGas: tip };
    }
    if (fees.maxFeePerGas > MAX_FEE_PER_GAS) throw new Error(`Gas price is over the cap (${fees.maxFeePerGas} wei)`);
    nonce ??= await pendingNonce();
    const tx = { to, data, gas, nonce, ...fees };
    try {
      const hash = await sendTransaction(tx);
      nonce++;
      return hash;
    } catch (err) {
      nonce = null;
      if (!isNonceError(err)) throw err;
    }
    nonce = await pendingNonce();
    try {
      const hash = await sendTransaction({ ...tx, nonce });
      nonce++;
      return hash;
    } catch (err) {
      nonce = null;
      throw isNonceError(err) ? new NonceError(err) : err;
    }
  };
}
