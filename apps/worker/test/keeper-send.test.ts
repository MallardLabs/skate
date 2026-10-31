import { HttpRequestError, keccak256, NonceTooHighError, NonceTooLowError, parseTransaction, TransactionNotFoundError, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { GAS_CAPS, isNonceError, isNonceTooHigh, keeperSender, MAX_FEE_PER_GAS, NonceError, SendUnknownError, signAndSend } from '../src/keeper/send';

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

  it('reads the nonce again and retries once when the chain says the nonce is past its own', async () => {
    const { client, state } = fakeClient();
    const nonces: number[] = [];
    let refuse = 1;
    const send = keeperSender(client, from, async (tx) => {
      nonces.push(tx.nonce);
      if (refuse-- > 0) {
        state.chainNonce = 5; // the pending count came from a node ahead of the one that refused the send
        throw new NonceTooHighError({ nonce: tx.nonce });
      }
      return '0x01';
    });
    await send(to, '0x', 'fill');
    await send(to, '0x', 'fill');
    expect(nonces).toEqual([7, 5, 6]);
    expect(state.nonceReads).toBe(2);
  });

  it('throws NonceError when the retry is refused too, and resyncs before the next send', async () => {
    const { client, state } = fakeClient();
    let refuse = 2;
    const send = keeperSender(client, from, async (tx) => {
      if (refuse-- > 0) throw new NonceTooHighError({ nonce: tx.nonce });
      return '0x01';
    });
    await expect(send(to, '0x', 'fill')).rejects.toBeInstanceOf(NonceError);
    await send(to, '0x', 'fill');
    expect(state.nonceReads).toBe(3);
  });

  it('never retries a refusal that says the nonce is taken: that transaction may be this call (2026-10-29 final N-9)', async () => {
    for (const refusal of [new NonceTooLowError({ nonce: 7 }), new Error('already known'), new Error('invalid nonce')]) {
      const { client } = fakeClient();
      const nonces: number[] = [];
      const send = keeperSender(client, from, async (tx) => {
        nonces.push(tx.nonce);
        throw refusal;
      });
      await expect(send(to, '0x', 'fill')).rejects.toBe(refusal);
      expect(nonces).toEqual([7]);
    }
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
      getTransactionCount: async () => state.chainNonce,
    } as unknown as Pick<PublicClient, 'sendRawTransaction' | 'getTransaction' | 'getTransactionCount'>;
    const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const send = keeperSender(client, account.address, signAndSend(rpc, account, robinhoodTestnet));
    const hash = await send(to, '0x', 'fill');
    expect(landed).toEqual([hash]);
    await send(to, '0x', 'fill');
    expect(landed).toHaveLength(2);
  });

  /**
   * The chain took the first send, its answer was lost and the transport's retry was told "nonce too low"; the lookup
   * by hash then answers as `lookup` says, and the `latest` nonce is the chain's (one past the landed transaction).
   * 'not sent': the node refuses the first send with `refusal` without taking it, and the chain has nothing.
   */
  function lostAnswer(lookup: 'fails' | 'behind' | 'not sent', refusal: (nonce: number) => Error = (nonce) => new NonceTooLowError({ nonce })) {
    const { client, state } = fakeClient();
    const landed: { hash: Hex; nonce: number }[] = [];
    let lose = 1;
    const rpc = {
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
        const tx = parseTransaction(serializedTransaction);
        if (lookup === 'not sent' && lose-- > 0) throw refusal(tx.nonce!); // refused, not taken
        if (tx.nonce !== state.chainNonce) throw new NonceTooLowError({ nonce: tx.nonce });
        landed.push({ hash: keccak256(serializedTransaction), nonce: tx.nonce! });
        state.chainNonce++;
        if (lose-- > 0) throw new NonceTooLowError({ nonce: tx.nonce });
        return keccak256(serializedTransaction);
      },
      getTransaction: async ({ hash }: { hash: Hex }) => {
        if (lookup === 'fails') throw new HttpRequestError({ url: 'https://rpc.invalid', status: 503, details: 'Service Unavailable' });
        if (lookup === 'behind' || !landed.some((t) => t.hash === hash)) throw new TransactionNotFoundError({ hash });
        return { hash };
      },
      getTransactionCount: async () => state.chainNonce,
    } as unknown as Pick<PublicClient, 'sendRawTransaction' | 'getTransaction' | 'getTransactionCount'>;
    const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    return { send: keeperSender(client, account.address, signAndSend(rpc, account, robinhoodTestnet)), landed };
  }

  it("doesn't send a call again when it can't tell whether the first send landed (2026-10-29 final F-04)", async () => {
    // The lookup fails (a flaky RPC), or a node behind says "not found" while the nonce signed is already used.
    for (const lookup of ['fails', 'behind'] as const) {
      const { send, landed } = lostAnswer(lookup);
      await expect(send(to, '0xdeadbeef', 'fill')).rejects.toThrow('Send may have landed');
      expect(landed.map((t) => t.nonce)).toEqual([7]);
    }
  });

  it('sends again with a new nonce only after "nonce too high", a definite not-found and the nonce signed unused (2026-10-29 final F-04, N-9)', async () => {
    const { send, landed } = lostAnswer('not sent', (nonce) => new NonceTooHighError({ nonce }));
    await send(to, '0xdeadbeef', 'fill');
    expect(landed.map((t) => t.nonce)).toEqual([7]);
  });

  it("doesn't send again after a refusal that says the nonce is taken, though nothing shows on chain (2026-10-29 final N-9)", async () => {
    // A node behind the one that took the call would answer the lookup and the nonce read just like this.
    const refusals = [
      (nonce: number) => new NonceTooLowError({ nonce }),
      () => new Error('already known'),
      () => new Error('invalid nonce'),
      () => new Error('nonce has already been used'),
    ];
    for (const refusal of refusals) {
      const { send, landed } = lostAnswer('not sent', refusal);
      const err = await send(to, '0xdeadbeef', 'fill').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SendUnknownError);
      expect(landed).toEqual([]);
    }
  });

  it('tells nonce errors from others, including an RPC that words them its own way', () => {
    expect(isNonceError(new NonceTooLowError({ nonce: 1 }))).toBe(true);
    expect(isNonceError(new Error('nonce too high'))).toBe(true);
    expect(isNonceError(new Error('execution reverted'))).toBe(false);
    // Only "too high" says the nonce is free to try again.
    expect(isNonceTooHigh(new NonceTooHighError({ nonce: 1 }))).toBe(true);
    expect(isNonceTooHigh(new Error('nonce too high'))).toBe(true);
    expect(isNonceTooHigh(new NonceTooLowError({ nonce: 1 }))).toBe(false);
    expect(isNonceTooHigh(new Error('invalid nonce'))).toBe(false);
  });

  it('passes on a refusal that has nothing to do with the nonce, as before', async () => {
    const { send, landed } = lostAnswer('not sent', () => new Error('unknown transaction type'));
    const err = await send(to, '0xdeadbeef', 'fill').catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(SendUnknownError);
    expect((err as Error).message).toBe('unknown transaction type');
    expect(landed).toEqual([]);
  });
});
