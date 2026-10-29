import { predictAccount, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { holdersOf, readHealth, readOpenPositions } from '../src/alerts/chain';
import { at, D, fakeClient } from './alerts-chain-fake';

// Since account v5 every position is held by the wallet's skate9 account, not the wallet. The alerts must read every
// holder a wallet can have: its current account, its previous-version account, older accounts still listed in the
// deployment, and the wallet itself (legacy bundles), and report the least healthy open position in each market.

const WALLET = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7' as Address;
const MARKETS = D.markets.filter((m) => !m.vault).slice(0, 2);
const [M1, M2] = MARKETS as [SkateMarket, SkateMarket];
const ACCOUNT = predictAccount(D.accounts!, WALLET);
const PREVIOUS = predictAccount(D.previousAccounts!, WALLET);
const OLDER = {
  factory: '0x00000000000000000000000000000000000f0001' as Address,
  implementation: '0x00000000000000000000000000000000000f0002' as Address,
  version: 7.1 as const,
};
const OLDER_ACCOUNT = predictAccount(OLDER, WALLET);

const deployment = (extra: object = {}): SkateDeployment => ({ ...D, markets: MARKETS, olderAccounts: [], ...extra }) as SkateDeployment;
const lower = (a: string) => a.toLowerCase();

describe('holdersOf', () => {
  it('lists the current account, the previous one, older ones, then the wallet', () => {
    expect(holdersOf({ ...D, olderAccounts: [] }, WALLET)).toEqual([ACCOUNT, PREVIOUS, WALLET]);
    expect(holdersOf({ ...D, olderAccounts: [OLDER] }, WALLET)).toEqual([ACCOUNT, PREVIOUS, OLDER_ACCOUNT, WALLET]);
    expect(holdersOf({ ...D, previousAccounts: null, olderAccounts: [] }, WALLET)).toEqual([ACCOUNT, WALLET]);
    expect(holdersOf({ ...D, accounts: null, previousAccounts: null, olderAccounts: [] }, WALLET)).toEqual([WALLET]);
    // Testnet lists v3 to v7 after v8 and v7.1.
    expect(holdersOf(D, WALLET)).toHaveLength(3 + D.olderAccounts.length);
    expect(D.olderAccounts.length).toBeGreaterThan(0);
  });
});

describe('readHealth', () => {
  it("alerts on a position only the wallet's account holds (the audit's case)", async () => {
    const asked: string[] = [];
    const client = fakeClient({ positions: { [lower(ACCOUNT)]: { [M1.id]: at(M1, 1.01) } } }, asked);
    const { byAddress, errors } = await readHealth(client, deployment(), [WALLET]);
    expect(errors).toEqual([]);
    const m1 = byAddress.get(WALLET)!.find((p) => p.symbol === M1.symbol)!;
    expect(m1.open).toBe(true);
    expect(m1.healthFactor).toBeCloseTo(1.01, 2);
    expect(new Set(asked)).toEqual(new Set([lower(ACCOUNT), lower(PREVIOUS), lower(WALLET)]));
  });

  it("reads a position still in the previous version's account", async () => {
    const client = fakeClient({ positions: { [lower(PREVIOUS)]: { [M2.id]: at(M2, 1.1) } } });
    const { byAddress } = await readHealth(client, deployment(), [WALLET]);
    expect(byAddress.get(WALLET)!.find((p) => p.symbol === M2.symbol)!.healthFactor).toBeCloseTo(1.1, 2);
  });

  it('takes the least healthy open position in a market, not a collateral-only one', async () => {
    const client = fakeClient({
      positions: {
        [lower(WALLET)]: { [M1.id]: [0n, 10n ** BigInt(M1.collateral.decimals)] }, // collateral only: no debt
        [lower(ACCOUNT)]: { [M1.id]: at(M1, 1.16) },
      },
    });
    const { byAddress } = await readHealth(client, deployment(), [WALLET]);
    const m1 = byAddress.get(WALLET)!.find((p) => p.symbol === M1.symbol)!;
    expect(m1.healthFactor).toBeCloseTo(1.16, 2);
    // No position anywhere: reported closed, so its alert state can reset.
    expect(byAddress.get(WALLET)!.find((p) => p.symbol === M2.symbol)).toMatchObject({ open: false });
  });

  it("skips a market where any holder's read failed, so its alert state is kept", async () => {
    const client = fakeClient({
      positions: { [lower(ACCOUNT)]: { [M1.id]: at(M1, 1.01), [M2.id]: at(M2, 1.5) } },
      failing: new Set([`${lower(PREVIOUS)}:${M1.id}`]),
    });
    const { byAddress, errors } = await readHealth(client, deployment(), [WALLET]);
    expect(byAddress.get(WALLET)!.map((p) => p.symbol)).toEqual([M2.symbol]);
    expect(errors).toHaveLength(1);
    // Logs carry no addresses.
    expect(errors.join()).not.toMatch(/0x[0-9a-fA-F]{40}/);
  });

  it('reads accounts on older versions the deployment still lists', async () => {
    const client = fakeClient({ positions: { [lower(OLDER_ACCOUNT)]: { [M2.id]: at(M2, 1.04) } } });
    const { byAddress } = await readHealth(client, deployment({ olderAccounts: [OLDER] }), [WALLET]);
    expect(byAddress.get(WALLET)!.find((p) => p.symbol === M2.symbol)!.healthFactor).toBeCloseTo(1.04, 2);
  });
});

describe('readOpenPositions (/status)', () => {
  it("lists the account's open positions", async () => {
    const client = fakeClient({ positions: { [lower(ACCOUNT)]: { [M1.id]: at(M1, 1.2) } } });
    const { positions, incomplete } = await readOpenPositions({}, WALLET, { client, deployment: deployment() });
    expect(positions.map((p) => p.symbol)).toEqual([M1.symbol]);
    expect(incomplete).toBe(false);
  });
});
