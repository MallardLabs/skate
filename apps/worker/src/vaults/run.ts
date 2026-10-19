import { deployments, type SkateDeployment } from '@skate/sdk';
import { createWalletClient, parseAbi, type Address, type Hex, type PublicClient, type WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { mainnetClient, shortError, testnetClient, testnetTransport } from '../keeper/chain';
import { MAINNET_VAULTS } from '../keeper/config';
import { normalizePrivateKey } from '../keeper/run';

/**
 * Testnet vault markets (spUSDG) use a mock Spark vault whose savings rate (`vsr`) the keeper sets. This step keeps it
 * equal to the mainnet vault's, so the testnet earns what mainnet does, changes included (Spark moves it by
 * governance, a few times a year). One read of each side a run; a transaction only when they differ.
 */

const RECEIPT_TIMEOUT_MS = 20_000;
const RAY = 10n ** 27n;

export const SPARK_VAULT_ABI = parseAbi([
  'function vsr() view returns (uint256)',
  'function maxVsr() view returns (uint256)',
  'function setVsr(uint256 newVsr)',
  'function asset() view returns (address)',
  'function balanceOf(address owner) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256 assets)',
]);
const ERC20_ABI = parseAbi(['function balanceOf(address owner) view returns (uint256)']);

export type VaultRateAction =
  | { symbol: string; action: 'updated'; vsr: string; txHash: Hex }
  | { symbol: string; action: 'skipped'; reason: string }
  | { symbol: string; action: 'failed'; error: string };

/** Whether to copy mainnet's rate onto the testnet vault: only a different rate within the testnet vault's bounds. */
export function decideVaultRate(mainnetVsr: bigint, testnetVsr: bigint, maxVsr: bigint): { update: boolean; reason: string } {
  if (mainnetVsr === testnetVsr) return { update: false, reason: 'in sync' };
  if (mainnetVsr < RAY || mainnetVsr > maxVsr) return { update: false, reason: `mainnet rate ${mainnetVsr} is outside the testnet vault's bounds` };
  return { update: true, reason: 'rate changed' };
}

/** The deployment's vault markets that have a mainnet vault to follow, by symbol. */
export function followedVaults(d: Pick<SkateDeployment, 'markets'>): { symbol: string; testnet: Address; mainnet: Address }[] {
  return d.markets.flatMap((m) => {
    const mainnet = m.vault ? MAINNET_VAULTS[m.symbol] : undefined;
    return mainnet ? [{ symbol: m.symbol, testnet: m.collateral.address, mainnet }] : [];
  });
}

export async function runVaultRates(env: Env, opts: { deployment?: SkateDeployment } = {}): Promise<VaultRateAction[]> {
  const d = opts.deployment ?? deployments[robinhoodTestnet.id];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  const vaults = d ? followedVaults(d) : [];
  if (!pk || vaults.length === 0) return [];
  const account = privateKeyToAccount(pk);
  const client = testnetClient(env);
  const wallet = createWalletClient({ account, chain: robinhoodTestnet, transport: testnetTransport(env) });

  const actions: VaultRateAction[] = [];
  for (const v of vaults) {
    try {
      const [mainnetVsr, testnetVsr, maxVsr] = await Promise.all([
        mainnetClient(env).readContract({ address: v.mainnet, abi: SPARK_VAULT_ABI, functionName: 'vsr' }),
        client.readContract({ address: v.testnet, abi: SPARK_VAULT_ABI, functionName: 'vsr' }),
        client.readContract({ address: v.testnet, abi: SPARK_VAULT_ABI, functionName: 'maxVsr' }),
      ]);
      const decision = decideVaultRate(mainnetVsr, testnetVsr, maxVsr);
      if (!decision.update) {
        actions.push({ symbol: v.symbol, action: 'skipped', reason: decision.reason });
        continue;
      }
      const hash = await wallet.writeContract({ address: v.testnet, abi: SPARK_VAULT_ABI, functionName: 'setVsr', args: [mainnetVsr] });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      actions.push(
        receipt.status === 'success'
          ? { symbol: v.symbol, action: 'updated', vsr: mainnetVsr.toString(), txHash: hash }
          : { symbol: v.symbol, action: 'failed', error: `tx ${hash} reverted` },
      );
    } catch (err) {
      actions.push({ symbol: v.symbol, action: 'failed', error: shortError(err) });
    }
  }
  const changed = actions.filter((a) => a.action !== 'skipped');
  if (changed.length) {
    console.log(`[vaults] ${changed.map((a) => (a.action === 'updated' ? `${a.symbol} vsr ${a.vsr} ${a.txHash}` : `${a.symbol} ${a.action}`)).join(' | ')}`);
  }
  return actions;
}

export type RedeemResult = { action: 'none' } | { action: 'short'; idle: bigint; needed: bigint } | { action: 'sent'; hash: Hex };

/**
 * Redeem every share of `vault` that `owner` holds, for its asset to `owner`: what the trimmer does with a vault
 * market's collateral, so its USDG comes back for the next trim. Nothing to do when it holds none; 'short' (no
 * transaction) when the vault doesn't hold that much USDG idle, as Spark's may not: the shares wait for a later run.
 */
export async function redeemAllShares(client: PublicClient, wallet: WalletClient, vault: Address, owner: Address): Promise<RedeemResult> {
  const shares = await client.readContract({ address: vault, abi: SPARK_VAULT_ABI, functionName: 'balanceOf', args: [owner] });
  if (shares === 0n) return { action: 'none' };
  const [asset, needed] = await Promise.all([
    client.readContract({ address: vault, abi: SPARK_VAULT_ABI, functionName: 'asset' }),
    client.readContract({ address: vault, abi: SPARK_VAULT_ABI, functionName: 'convertToAssets', args: [shares] }),
  ]);
  const idle = await client.readContract({ address: asset, abi: ERC20_ABI, functionName: 'balanceOf', args: [vault] });
  if (idle < needed) return { action: 'short', idle, needed };
  const hash = await wallet.writeContract({
    address: vault,
    abi: SPARK_VAULT_ABI,
    functionName: 'redeem',
    args: [shares, owner, owner],
    account: wallet.account!,
    chain: wallet.chain,
  });
  return { action: 'sent', hash };
}
