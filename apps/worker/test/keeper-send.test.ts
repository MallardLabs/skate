import { keccak256, NonceTooLowError, TransactionNotFoundError, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { GAS_CAPS, isNonceError, keeperSender, MAX_FEE_PER_GAS, NonceError, signAndSend } from '../src/keeper/send';

const to = '0x00000000000000000000000000000000000000c1' as Address;
const from = '0x0000000000000000000000000000000000000eee' as Address;

/** A client whose estimate and fees the test sets, counting nonce reads (the chain's pending count is `chainNonce`). */
function fakeClient(o: { gas?: bigint; maxFeePerGas?: bigint } = {}) {
  const state = { nonceReads: 0, feeReads: 0, chainNonce: 7 };
  const client = {
    estimateGas: async () => o.gas ?? 200_000n,
    getTransactionCount: async () => {
      state.nonceReads++;
      return state.chainNonce;
    },
    estimateFeesPerGas: async () => {
      state.feeReads++;
      return { maxFeePerGas: o.maxFeePerGas ?? 12_000_000n, maxPriorityFeePerGas: 1_000n };
    },
  } as unknown as Pick<PublicClient, 'estimateGas' | 'getTransactionCount' | 'estimateFeesPerGas'>;
  return { client, state };
}

type Tx = { to: Address; data: Hex; gas: bigint; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

describe('keeper sends (B:L-31, A:H633, B:L-29)', () => {
  it('pads the estimate 30%, never past its kind cap, with capped fees and no tip', async () => {
    const { client, state } = fakeClient({ gas: 400_000n });
    const sent: Tx[] = [];
    const send = keeperSender(client, from, async (tx) => (sent.push(tx), '0x01'));
    await send(to, '0x', 'trim');
    await send(to, '0x', 'fill');
    expect(sent.map((t) => t.gas)).toEqual([GAS_CAPS.trim, 520_000n]);
    expect(sent.map((t) => t.nonce)).toEqual([7, 8]);
    expect(sent[0]).toMatchObject({ maxFeePerGas: 12_000_000n, maxPriorityFeePerGas: 0n });
    expect(state).toMatchObject({ nonceReads: 1, feeReads: 1 });
  });

  it('refuses an estimate past its kind cap, before taking a nonce', async () => {
    const { client, state } = fakeClient({ gas: 30_000_000n });
    const sent: Tx[] = [];
    const send = keeperSender(client, from, async (tx) => (sent.push(tx), '0x01'));
    await expect(send(to, '0x', 'expire')).rejects.toThrow('Gas estimate 30000000 is over the expire cap');
    expect(sent).toEqual([]);
    expect(state.nonceReads).toBe(0);
  });

  it('refuses fees past MAX_FEE_PER_GAS', async () => {
    const { client } = fakeClient({ gas: 40_000n, maxFeePerGas: MAX_FEE_PER_GAS + 1n });
    const send = keeperSender(client, from, async () => '0x01');
    await expect(send(to, '0x', 'feed')).rejects.toThrow('Gas price is over the cap');
  });

  it('reads the nonce again and retries once when the chain refuses it', async () => {
    const { client, state } = fakeClient();
    const nonces: number[] = [];
    let refuse = 1;
    const send = keeperSender(client, from, async (tx) => {
      nonces.push(tx.nonce);
      if (refuse-- > 0) {
        state.chainNonce = 9; // another run's transactions landed
        throw new NonceTooLowError({ nonce: tx.nonce });
      }
      return '0x01';
    });
    await send(to, '0x', 'fill');
    await send(to, '0x', 'fill');
    expect(nonces).toEqual([7, 9, 10]);
    expect(state.nonceReads).toBe(2);
  });

  it('throws NonceError when the retry is refused too, and resyncs before the next send', async () => {
    const { client, state } = fakeClient();
    let refuse = 2;
    const send = keeperSender(client, from, async (tx) => {
      if (refuse-- > 0) throw new NonceTooLowError({ nonce: tx.nonce });
      return '0x01';
    });
    await expect(send(to, '0x', 'fill')).rejects.toBeInstanceOf(NonceError);
    await send(to, '0x', 'fill');
    expect(state.nonceReads).toBe(3);
  });

  it('sends a call once when its first send landed but the answer was lost (2026-10-29 lead a)', async () => {
    // The node took the transaction, the answer timed out, and the transport's retry was told "nonce too low".
    const { client, state } = fakeClient();
    const landed: Hex[] = [];
    let lose = 1;
    const rpc = {
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
        landed.push(keccak256(serializedTransaction));
        state.chainNonce++;
        if (lose-- > 0) throw new NonceTooLowError({ nonce: state.chainNonce - 1 });
        return keccak256(serializedTransaction);
      },
      getTransaction: async ({ hash }: { hash: Hex }) => {
        if (!landed.includes(hash)) throw new TransactionNotFoundError({ hash });
        return { hash };
      },
    } as unknown as Pick<PublicClient, 'sendRawTransaction' | 'getTransaction'>;
    const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const send = keeperSender(client, account.address, signAndSend(rpc, account, robinhoodTestnet));
    const hash = await send(to, '0x', 'fill');
    expect(landed).toEqual([hash]);
    await send(to, '0x', 'fill');
    expect(landed).toHaveLength(2);
  });

  it('tells nonce errors from others, including an RPC that words them its own way', () => {
    expect(isNonceError(new NonceTooLowError({ nonce: 1 }))).toBe(true);
    expect(isNonceError(new Error('nonce too high'))).toBe(true);
    expect(isNonceError(new Error('execution reverted'))).toBe(false);
  });
});
