// A stand-in for the testnet that answers the SDK's market snapshot reads, Morpho positions and authorizations, the
// accounts' trimsOff, and older factories' accountOf, for the alerts' chain reads.
import { deployments, type SkateMarket } from '@skate/sdk';
import type { Address, PublicClient } from 'viem';

export const D = deployments[46630]!;
export const ZERO = '0x0000000000000000000000000000000000000000';

/** Borrow shares and collateral (one whole token at $100) for a position at about `health`. */
export function at(market: SkateMarket, health: number): [bigint, bigint] {
  const coll = 10n ** BigInt(market.collateral.decimals);
  const debt = BigInt(Math.floor((100 * 1e6 * Number(market.params.lltv)) / 1e18 / health));
  return [debt * 10n ** 6n, coll]; // 1e6 shares per asset at the totals below
}

export interface FakeChain {
  /** holder (lowercase) → market id → [borrowShares, collateral]. */
  positions?: Record<string, Record<string, [bigint, bigint]>>;
  /** `holder:marketId` (lowercase) whose position read fails. */
  failing?: Set<string>;
  /** Older factories' accountOf answers (lowercase factory → account); missing = the read fails. */
  older?: Record<string, Address>;
  /** Market id → its trim contract and where trims start (preLltv, WAD). */
  trims?: Record<string, { address: Address; preLltv: bigint }>;
  /** `holder:trimContract` (lowercase) pairs Morpho has authorized. */
  authorized?: Set<string>;
  /** `holder:marketId` (lowercase) with trims turned off. */
  trimsOff?: Set<string>;
}

export function fakeClient(chain: FakeChain, asked: string[] = []): PublicClient {
  const trimByAddress = (a: string) => Object.values(chain.trims ?? {}).find((t) => t.address.toLowerCase() === a.toLowerCase());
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
        case 'trimmerFor': {
          const id = D.markets.find((m) => m.params.oracle === (args![0] as SkateMarket['params']).oracle)!.id;
          return chain.trims?.[id]?.address ?? ZERO;
        }
        case 'preLiquidationParams': {
          const t = trimByAddress(address)!;
          return { preLltv: t.preLltv, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n, preLiquidationOracle: ZERO };
        }
        case 'isAuthorized':
          return !!chain.authorized?.has(`${String(args![0]).toLowerCase()}:${String(args![1]).toLowerCase()}`);
        case 'trimsOff':
          return !!chain.trimsOff?.has(`${address.toLowerCase()}:${String(args![0])}`);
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
