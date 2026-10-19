import { deployments, type SkateDeployment, type SkateMarket } from '@skate/sdk';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SPUSDG_APY, MAINNET_VAULTS, spusdgApy } from '../src/keeper/config';
import { decideVaultRate, followedVaults, runVaultRates } from '../src/vaults/run';

const RAY = 10n ** 27n;
/** Spark's spUSDG rate on Robinhood Chain mainnet (3.80%) and its cap (6%). */
const VSR = 1_000_000_001_182_641_576_793_209_935n;
const MAX = 1_000_000_001_847_694_957_439_350_562n;

describe('vault rate keeper', () => {
  it("copies mainnet's rate only when it differs and fits the testnet vault's bounds", () => {
    expect(decideVaultRate(VSR, VSR, MAX)).toEqual({ update: false, reason: 'in sync' });
    expect(decideVaultRate(VSR, RAY, MAX)).toEqual({ update: true, reason: 'rate changed' });
    expect(decideVaultRate(RAY, VSR, MAX)).toEqual({ update: true, reason: 'rate changed' });
    expect(decideVaultRate(MAX + 1n, VSR, MAX).update).toBe(false);
    expect(decideVaultRate(RAY - 1n, VSR, MAX).update).toBe(false);
  });

  it("follows the testnet's spUSDG vault, which mirrors Spark's mainnet vault", () => {
    const d = deployments[46630]!;
    const sp = d.markets.find((m) => m.symbol === 'spUSDG')!;
    expect(sp.vault).toBe(true);
    expect(followedVaults(d)).toEqual([{ symbol: 'spUSDG', testnet: sp.collateral.address, mainnet: MAINNET_VAULTS.spUSDG }]);
    expect(MAINNET_VAULTS.spUSDG).toBe('0xde770c84FE66E063336b31737cFE9790f18c4087');
  });

  it('ignores markets that are not vaults, or have no mainnet vault', () => {
    const d = deployments[46630]!;
    const other: SkateMarket = { ...d.markets.find((m) => m.vault)!, symbol: 'otherUSDG' };
    expect(followedVaults({ markets: d.markets.filter((m) => !m.vault) })).toEqual([]);
    expect(followedVaults({ markets: [other] })).toEqual([]);
  });

  it('does nothing without a key or a vault market', async () => {
    expect(await runVaultRates({})).toEqual([]);
    const noVaults = { ...deployments[46630]!, markets: [] } as SkateDeployment;
    expect(await runVaultRates({ KEEPER_PK: '0x' + '11'.repeat(32) }, { deployment: noVaults })).toEqual([]);
  });

  it('reads SPUSDG_APY with a default', () => {
    expect(spusdgApy({})).toBe(DEFAULT_SPUSDG_APY);
    expect(spusdgApy({ SPUSDG_APY: '0.041' })).toBe(0.041);
    for (const bad of ['', 'abc', '-0.01', '1']) expect(spusdgApy({ SPUSDG_APY: bad })).toBe(DEFAULT_SPUSDG_APY);
  });
});
