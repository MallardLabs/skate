import { accountAbi, accountAbiV71, accountAbiV8, deployments, MAX_FEE_BPS, type SkateMarket } from '@skate/sdk';
import { decodeFunctionResult, encodeFunctionResult, type Abi, type Address, type Hex, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { readLiveOrders } from '../src/chunks/run';

const d = deployments[46630]!;
const nvda = d.markets.find((m) => m.symbol === 'NVDA')!;
const mstr = d.markets.find((m) => m.symbol === 'MSTR')!;
const account = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;

const order = (m: SkateMarket, extra: Record<string, unknown> = {}) => ({
  market: m.params,
  loanLeft: 900n,
  borrowLeft: 1_800n,
  chunksLeft: 9,
  chunksTotal: 10,
  maxOracleDeviationBps: 100,
  minInterval: 60,
  lastFill: 1_000,
  deadline: 2_000,
  maxLtv: 10n ** 17n,
  ...extra,
});

/** What each account's liveOrders() returns, encoded with its own version's ABI. */
function answers(entries: [Address, Abi, readonly SkateMarket[], Record<string, unknown>][]): Map<string, Hex> {
  return new Map(
    entries.map(([a, abi, markets, extra]) => [
      a.toLowerCase(),
      encodeFunctionResult({
        abi,
        functionName: 'liveOrders',
        result: [markets.map((m) => m.id), markets.map((m) => order(m, extra))],
      } as never),
    ]),
  );
}

/** A multicall that decodes each account's answer with the ABI it is asked with, as viem's does. */
function chain(raw: Map<string, Hex>) {
  return {
    multicall: async ({ contracts }: { contracts: { address: Address; abi: Abi; functionName: string }[] }) =>
      contracts.map((c) => {
        try {
          return { status: 'success', result: decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data: raw.get(c.address.toLowerCase())! }) };
        } catch (error) {
          return { status: 'failure', error };
        }
      }),
  } as unknown as PublicClient;
}

describe('chunk orders by account version', () => {
  it("reads v8 accounts' orders with v8's ABI, one order or two", async () => {
    const raw = answers([
      [account(1), accountAbiV8, [nvda], { feeBps: 10 }],
      [account(2), accountAbiV8, [nvda, mstr], { feeBps: 10 }],
    ]);
    const live = await readLiveOrders(chain(raw), d, [account(1), account(2)], 8);
    expect(live.map((o) => o?.map((x) => x.market.symbol))).toEqual([['NVDA'], ['NVDA', 'MSTR']]);
    expect(live[0]![0]).toMatchObject({ loanLeft: 900n, borrowLeft: 1_800n, chunksLeft: 9, feeBps: 10, maxLtv: 10n ** 17n, version: 8 });
    expect(live[0]![0]!.collateralAfter).toBeUndefined();
  });

  it("reads v9 accounts' orders with their collateral and guard", async () => {
    const raw = answers([[account(3), accountAbi, [nvda], { feeBps: 10, collateralAfter: 5n * 10n ** 18n, guard: 2 }]]);
    const [orders] = await readLiveOrders(chain(raw), d, [account(3)], 9);
    expect(orders).toEqual([expect.objectContaining({ collateralAfter: 5n * 10n ** 18n, guard: 2, feeBps: 10, version: 9 })]);
  });

  it('reads v7.1 orders, which carry no fee of their own', async () => {
    const raw = answers([[account(4), accountAbiV71, [mstr], {}]]);
    const [orders] = await readLiveOrders(chain(raw), d, [account(4)], 7.1);
    expect(orders).toEqual([expect.objectContaining({ feeBps: MAX_FEE_BPS, version: 7.1 })]);
  });

  it("leaves out an account whose answer isn't its version's shape", async () => {
    const raw = answers([[account(5), accountAbiV8, [nvda], { feeBps: 10 }]]);
    expect(await readLiveOrders(chain(raw), d, [account(5)], 9)).toEqual([null]);
  });
});
