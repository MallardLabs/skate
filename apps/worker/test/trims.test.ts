import { deployments, usdToOraclePrice } from '@skate/sdk';
import type { Address, Hex, PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { keeperSender } from '../src/keeper/send';
import { planPage, readTrimsAllowed, type TrimSnap } from '../src/trims/run';

const d = deployments[46630]!;
const market = d.markets.find((m) => m.symbol === 'cbBTC')!;
const PL = '0x00000000000000000000000000000000000000c1' as Address;
const account = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
// cbBTC at $120,000, with borrow shares worth exactly 1e-6 USDG each.
const snap = {
  market,
  oraclePrice: usdToOraclePrice(market, 120_000),
  trims: {
    address: PL,
    preLltv: (market.params.lltv * 97n) / 100n,
    preLCF1: 50000000000000000n,
    preLCF2: 200000000000000000n,
    preLIF1: 1010000000000000000n,
    preLIF2: 1020000000000000000n,
  },
  state: { totalSupplyAssets: 0n, totalSupplyShares: 0n, totalBorrowAssets: 10n ** 12n, totalBorrowShares: 10n ** 18n, lastUpdate: 0n, fee: 0n },
} as unknown as TrimSnap;
// Inside the trim band: debt at 98.5% of the way to the LLTV, of `sats` of collateral.
const inBand = (sats: bigint) => {
  const valueUsdg = (sats * 120_000n * 10n ** 6n) / 10n ** 8n;
  const debt = (valueUsdg * ((market.params.lltv * 985n) / 1000n)) / 10n ** 18n;
  return { status: 'success' as const, result: [0n, debt * 10n ** 6n, sats] as const };
};

describe('trims (DOS-3)', () => {
  it('leaves out dust trims that would seize nothing', () => {
    // 1 BTC: a real trim. 5 sats ($0.006): the slice is worth less than a sat, and Morpho won't withdraw zero.
    const planned = planPage([snap], [account(1), account(2)], [inBand(10n ** 8n), inBand(5n)]);
    expect(planned.map((p) => p.account)).toEqual([account(1)]);
    expect(planned[0]!.plan.seized).toBeGreaterThan(0n);
  });

  it('skips accounts with trims off or the PreLiquidation not authorized, in one multicall', async () => {
    const calls: { functionName: string; args: readonly unknown[] }[][] = [];
    // Account 1: authorized, trims on. 2: trims off. 3: not authorized (a new PreLiquidation before syncTrims).
    // 4: authorized, no trimsOff (an older account). 5: authorization unreadable.
    const client = {
      multicall: async ({ contracts }: { contracts: { functionName: string; args: readonly unknown[]; address: Address }[] }) => {
        calls.push(contracts);
        return contracts.map((c) => {
          const who = c.functionName === 'isAuthorized' ? (c.args[0] as Address) : c.address;
          if (c.functionName === 'isAuthorized') {
            if (who === account(5)) return { status: 'failure', error: new Error('rpc') };
            return { status: 'success', result: who !== account(3) };
          }
          if (who === account(4)) return { status: 'failure', error: new Error('no trimsOff') };
          return { status: 'success', result: who === account(2) };
        });
      },
    } as unknown as Pick<PublicClient, 'multicall'>;
    const planned = [1, 2, 3, 4, 5].map((n) => ({ snap, account: account(n) }));
    expect(await readTrimsAllowed(client, d, planned)).toEqual([true, false, false, true, false]);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({ functionName: 'isAuthorized', args: [account(1), PL] });
    expect(calls[0]![1]).toMatchObject({ functionName: 'trimsOff', args: [market.id], address: account(1) });
    expect(await readTrimsAllowed(client, d, [])).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('sends 30% over the gas estimate (B:L-31)', async () => {
    const client = {
      estimateGas: async () => 200_000n,
      getTransactionCount: async () => 7,
      estimateFeesPerGas: async () => ({ maxFeePerGas: 12_000_000n, maxPriorityFeePerGas: 0n }),
    } as unknown as Pick<PublicClient, 'estimateGas' | 'getTransactionCount' | 'estimateFeesPerGas'>;
    const gas: bigint[] = [];
    const send = keeperSender(client, account(0xeee), async (tx) => {
      gas.push(tx.gas);
      return '0x01';
    });
    await send(account(1), '0x', 'trim');
    expect(gas).toEqual([260_000n]);
  });

  it("keeps counting the nonce when a trim's gas estimate reverts, and resyncs only after a failed send", async () => {
    const BAD = account(0xbad);
    let counts = 0;
    const client = {
      estimateGas: async ({ to }: { to: Address }) => {
        if (to === BAD) throw new Error('Unauthorized');
        return 100_000n;
      },
      getTransactionCount: async () => {
        counts++;
        return 7;
      },
      estimateFeesPerGas: async () => ({ maxFeePerGas: 12_000_000n, maxPriorityFeePerGas: 0n }),
    } as unknown as Pick<PublicClient, 'estimateGas' | 'getTransactionCount' | 'estimateFeesPerGas'>;
    const nonces: number[] = [];
    let failNext = false;
    const send = keeperSender(client, account(0xeee), async (tx) => {
      if (failNext) {
        failNext = false;
        throw new Error('rpc down');
      }
      nonces.push(tx.nonce);
      return `0x${tx.nonce.toString(16).padStart(64, '0')}` as Hex;
    });

    await send(account(1), '0x', 'trim');
    await expect(send(BAD, '0x', 'trim')).rejects.toThrow('Unauthorized');
    await send(account(2), '0x', 'trim');
    // Back to back, with no resync between: the reverting trim never took a nonce.
    expect(nonces).toEqual([7, 8]);
    expect(counts).toBe(1);

    failNext = true;
    await expect(send(account(3), '0x', 'trim')).rejects.toThrow('rpc down');
    await send(account(4), '0x', 'trim');
    expect(counts).toBe(2);
    expect(nonces).toEqual([7, 8, 7]);
  });
});
