import { deployments, predictAccount, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import type { Address, PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { holdersOf, readHealth, readOpenPositions } from '../src/alerts/chain';

// Since account v5 every position is held by the wallet's skate9 account, not the wallet. The alerts must read every
// holder a wallet can have: its current account, its previous-version account, older accounts still listed in the
// deployment, and the wallet itself (legacy bundles), and report the least healthy open position in each market.

const WALLET = '0x48b8dEC6329b6514a56BF98aC2188602D4709cF7' as Address;
const D = deployments[46630]!;
const MARKETS = D.markets.filter((m) => !m.vault).slice(0, 2);
const [M1, M2] = MARKETS as [SkateMarket, SkateMarket];
const ACCOUNT = predictAccount(D.accounts!, WALLET);
const PREVIOUS = predictAccount(D.previousAccounts!, WALLET);
const OLDER_FACTORY = '0x00000000000000000000000000000000000f0001' as Address;
const OLDER_ACCOUNT = '0x00000000000000000000000000000000000a0001' as Address;
const ZERO = '0x0000000000000000000000000000000000000000';

/** Borrow shares and collateral (one whole token at $100) for a position at about `health`. */
function at(market: SkateMarket, health: number): [bigint, bigint] {
  const coll = 10n ** BigInt(market.collateral.decimals);
  const debt = BigInt(Math.floor((100 * 1e6 * Number(market.params.lltv)) / 1e18 / health));
  return [debt * 10n ** 6n, coll]; // 1e6 shares per asset at the totals below
}

interface Chain {
  /** holder (lowercase) → market id → [borrowShares, collateral]. */
  positions?: Record<string, Record<string, [bigint, bigint]>>;
  /** `holder:marketId` (lowercase) whose position read fails. */
  failing?: Set<string>;
  /** Older factories' accountOf answers (lowercase factory → account); missing = the read fails. */
  older?: Record<string, Address>;
}

/** A client that answers the SDK's market snapshot reads and Morpho.position for the given holders. */
function fakeClient(chain: Chain, asked: string[] = []): PublicClient {
  return {
    getBlock: async () => ({ timestamp: 1_800_000_000n }),
    readContract: async ({ address, functionName, args }: { address: string; functionName: string; args?: readonly unknown[] }) => {
      switch (functionName) {
        case 'market':
          return [10n ** 12n, 10n ** 18n, 10n ** 12n, 10n ** 18n, 1_800_000_000n, 0n];
        case 'price': {
          const m = D.markets.find((x) => x.params.oracle.toLowerCase() === address.toLowerCase())!;
          return (10n ** 36n * 100n * 10n ** 6n) / 10n ** BigInt(m.collateral.decimals);
        }
        case 'latestRoundData':
          return [1n, 100n * 10n ** 8n, 0n, 1_800_000_000n, 1n];
        case 'extsload':
          return 0n;
        case 'feeBps':
          return 10;
        case 'trimmerFor':
        case 'preLiquidationOf':
          return ZERO;
        case 'checkOpen':
          return 0;
        case 'guardOf':
          throw new Error('n/a');
        case 'borrowRateView':
          return 0n;
        case 'accountOf': {
          const a = chain.older?.[address.toLowerCase()];
          if (!a) throw new Error('accountOf failed');
          return a;
        }
        case 'position': {
          const id = String(args![0]);
          const who = String(args![1]).toLowerCase();
          asked.push(who);
          if (chain.failing?.has(`${who}:${id}`)) throw new Error('RPC Request failed');
          const p = chain.positions?.[who]?.[id];
          return p ? [0n, p[0], p[1]] : [0n, 0n, 0n];
        }
        default:
          throw new Error(`unexpected ${functionName}`);
      }
    },
  } as unknown as PublicClient;
}

const deployment = (extra: object = {}): SkateDeployment => ({ ...D, markets: MARKETS, ...extra }) as SkateDeployment;
const lower = (a: string) => a.toLowerCase();

describe('holdersOf', () => {
  it('lists the current account, the previous one, then the wallet', () => {
    expect(holdersOf(D, WALLET)).toEqual([ACCOUNT, PREVIOUS, WALLET]);
    expect(holdersOf({ ...D, previousAccounts: null }, WALLET)).toEqual([ACCOUNT, WALLET]);
    expect(holdersOf({ ...D, accounts: null, previousAccounts: null }, WALLET)).toEqual([WALLET]);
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

  it("reads older accounts the deployment lists, through their factory's accountOf", async () => {
    const d = deployment({ olderAccountFactories: [{ factory: OLDER_FACTORY, version: 7 }] });
    const client = fakeClient({
      older: { [lower(OLDER_FACTORY)]: OLDER_ACCOUNT },
      positions: { [lower(OLDER_ACCOUNT)]: { [M2.id]: at(M2, 1.04) } },
    });
    const { byAddress } = await readHealth(client, d, [WALLET]);
    expect(byAddress.get(WALLET)!.find((p) => p.symbol === M2.symbol)!.healthFactor).toBeCloseTo(1.04, 2);

    // An older account that can't be resolved could be the one at risk: nothing is reported for the wallet.
    const blind = await readHealth(fakeClient({}), d, [WALLET]);
    expect(blind.byAddress.get(WALLET)).toEqual([]);
    expect(blind.errors).toHaveLength(1);
  });
});

describe('readOpenPositions (/status)', () => {
  it("lists the account's open positions", async () => {
    const client = fakeClient({ positions: { [lower(ACCOUNT)]: { [M1.id]: at(M1, 1.2) } } });
    const open = await readOpenPositions({}, WALLET, { client, deployment: deployment() });
    expect(open.map((p) => p.symbol)).toEqual([M1.symbol]);
  });
});
