import { deployments, type SkateDeployment } from '@skate/sdk';
import { encodeFunctionData, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { robinhoodTestnet } from 'viem/chains';
import type { Env } from '../env';
import { readAgreed, rpcList, shortError } from '../keeper/chain';
import { DEFAULT_MAINNET_RPC, MAINNET_VAULTS } from '../keeper/config';
import { keeperAccount, normalizePrivateKey, signingSender } from '../keeper/run';
import { receiptWait, type Sender } from '../keeper/send';

/**
 * Testnet vault markets (spUSDG) use a mock Spark vault whose savings rate (`vsr`) the keeper sets. This step keeps it
 * equal to the mainnet vault's, so the testnet earns what mainnet does, changes included (Spark moves it by
 * governance, a few times a year). One read of each side a run; a transaction only when they differ. Mainnet's rate is
 * signed into a transaction, so it has the feed copy's bar: read from each MAINNET_RPC_URL entry on its own, two must
 * agree (keeper/chain.ts readAgreed).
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
  'function maxRedeem(address owner) view returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256 assets)',
]);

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

/**
 * The deployment's vault markets that have a mainnet vault to follow, by symbol: each testnet vault once, however many
 * markets (one per curator) take it as collateral.
 */
export function followedVaults(d: Pick<SkateDeployment, 'markets'>): { symbol: string; testnet: Address; mainnet: Address }[] {
  const seen = new Set<string>();
  return d.markets.flatMap((m) => {
    const mainnet = m.vault ? MAINNET_VAULTS[m.symbol] : undefined;
    if (!mainnet || seen.has(m.collateral.address.toLowerCase())) return [];
    seen.add(m.collateral.address.toLowerCase());
    return [{ symbol: m.symbol, testnet: m.collateral.address, mainnet }];
  });
}

export async function runVaultRates(env: Env, opts: { deployment?: SkateDeployment; deadline?: number } = {}): Promise<VaultRateAction[]> {
  const d = opts.deployment ?? deployments[robinhoodTestnet.id];
  const pk = normalizePrivateKey(env.KEEPER_PK);
  const vaults = d ? followedVaults(d) : [];
  if (!pk || vaults.length === 0) return [];
  const { client, send } = signingSender(env, keeperAccount(pk));

  const actions: VaultRateAction[] = [];
  for (const v of vaults) {
    try {
      const [mainnetVsr, testnetVsr, maxVsr] = await Promise.all([
        readAgreed(rpcList(env.MAINNET_RPC_URL, DEFAULT_MAINNET_RPC), (c) => c.readContract({ address: v.mainnet, abi: SPARK_VAULT_ABI, functionName: 'vsr' })),
        client.readContract({ address: v.testnet, abi: SPARK_VAULT_ABI, functionName: 'vsr' }),
        client.readContract({ address: v.testnet, abi: SPARK_VAULT_ABI, functionName: 'maxVsr' }),
      ]);
      const decision = decideVaultRate(mainnetVsr, testnetVsr, maxVsr);
      if (!decision.update) {
        actions.push({ symbol: v.symbol, action: 'skipped', reason: decision.reason });
        continue;
      }
      const hash = await send(v.testnet, encodeFunctionData({ abi: SPARK_VAULT_ABI, functionName: 'setVsr', args: [mainnetVsr] }), 'vsr');
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: receiptWait(RECEIPT_TIMEOUT_MS, opts.deadline) });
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

export type RedeemResult =
  | { action: 'none' }
  | { action: 'short'; shares: bigint }
  | { action: 'sent'; hash: Hex; redeemed: bigint; left: bigint };

/**
 * Redeem `owner`'s shares of `vault` for its asset to `owner`, as many as the vault lets it now (maxRedeem): what the
 * trimmer does with a vault market's collateral, so its USDG comes back for the next trim. Spark's vault pays out
 * only from the USDG it holds idle, so it may take part now and the rest in later runs. Nothing to do when it holds
 * none; 'short' (no transaction) when the vault can pay out nothing now.
 */
export async function redeemShares(client: PublicClient, send: Sender, vault: Address, owner: Address): Promise<RedeemResult> {
  const shares = await client.readContract({ address: vault, abi: SPARK_VAULT_ABI, functionName: 'balanceOf', args: [owner] });
  if (shares === 0n) return { action: 'none' };
  const most = await client.readContract({ address: vault, abi: SPARK_VAULT_ABI, functionName: 'maxRedeem', args: [owner] });
  const redeemed = most < shares ? most : shares;
  if (redeemed === 0n) return { action: 'short', shares };
  const hash = await send(vault, encodeFunctionData({ abi: SPARK_VAULT_ABI, functionName: 'redeem', args: [redeemed, owner, owner] }), 'redeem');
  return { action: 'sent', hash, redeemed, left: shares - redeemed };
}
